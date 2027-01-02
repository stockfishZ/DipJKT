use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::sync::{Mutex, RwLock};

use crate::data::KecamatanData;
use crate::geo::{
    haversine_meters, JAKARTA_MAX_LAT, JAKARTA_MAX_LNG, JAKARTA_MIN_LAT, JAKARTA_MIN_LNG,
};
use crate::models::{
    Coord, FloodSeverity, FloodZone, JakartaRegionId, KecamatanEntry, LiveContext,
    LiveContextSource, LiveFloods, LiveWeather, RegionForecastSlot, RegionWeather, WeatherAlert,
    WeatherAlertSeverity,
};
use crate::router::now_iso_utc;

pub const DEFAULT_ADM4: &str = "31.71.03.1001"; // Kemayoran / Jakarta Pusat
pub const BMKG_BASE_URL: &str = "https://api.bmkg.go.id/publik/prakiraan-cuaca";
pub const BMKG_NOWCAST_RSS_URL: &str = "https://www.bmkg.go.id/alerts/nowcast/id";
pub const PETABENCANA_FLOODS_URL: &str =
    "https://data.petabencana.id/floods?admin=ID-JK&minimum_state=1";
pub const LIVE_USER_AGENT: &str = "DipJKT-CV-Project/1.0";
pub const LIVE_TIMEOUT_SECS: u64 = 6;
pub const LIVE_CACHE_TTL_SECS: u64 = 15 * 60;
pub const OFFLINE_CACHE_TTL_SECS: u64 = 2 * 60;
pub const FORCE_REFRESH_COOLDOWN_SECS: u64 = 60;
pub const MAX_FLOOD_AGE_SECS: u64 = 24 * 60 * 60;
pub const MAX_FLOOD_FUTURE_SKEW_SECS: i64 = 60 * 60;
pub const SLOT_MATCH_MAX_HOURS: f64 = 1.5;
pub const MAX_KECAMATAN_PER_REQUEST: usize = 5;
const MAX_FORECAST_SLOTS: usize = 6;
const MAX_NOWCAST_CAP_FETCHES: usize = 2;
const MAX_UPSTREAM_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_UPSTREAM_REDIRECTS: usize = 3;
const ALLOWED_UPSTREAM_HOSTS: &[&str] =
    &["api.bmkg.go.id", "www.bmkg.go.id", "data.petabencana.id"];

/// Pick the nearest Jakarta administrative weather region for a `(lat, lng)` point.
pub fn nearest_jakarta_region_id(
    lat: f64,
    lng: f64,
    regions: Option<&BTreeMap<JakartaRegionId, RegionWeather>>,
) -> JakartaRegionId {
    if !lat.is_finite() || !lng.is_finite() {
        return JakartaRegionId::Pusat;
    }

    let mut best_id = JakartaRegionId::Pusat;
    let mut best_dist = f64::INFINITY;
    let mut checked_any = false;

    for meta_id in JakartaRegionId::ALL {
        let provided = regions.and_then(|map| map.get(&meta_id));
        if regions.is_some() && provided.is_none() {
            continue;
        }
        let (default_lat, default_lng) = meta_id.lat_lng();
        let (r_lat, r_lng) = match provided {
            Some(rw) if rw.lat.is_finite() && rw.lng.is_finite() => (rw.lat, rw.lng),
            _ => (default_lat, default_lng),
        };
        let dist = haversine_meters([lng, lat], [r_lng, r_lat]);
        checked_any = true;
        if dist < best_dist {
            best_dist = dist;
            best_id = meta_id;
        }
    }

    if !checked_any {
        for meta_id in JakartaRegionId::ALL {
            let (default_lat, default_lng) = meta_id.lat_lng();
            let dist = haversine_meters([lng, lat], [default_lng, default_lat]);
            if dist < best_dist {
                best_dist = dist;
                best_id = meta_id;
            }
        }
    }

    best_id
}

/// Pick the nearest forecast slot when a custom WIB departure hour is within ±1.5h of a slot.
/// Falls back to the region's current reading otherwise.
pub fn pick_region_slot(region: &RegionWeather, target_hour: f64) -> RegionWeather {
    let Some(slots) = region.slots.as_ref().filter(|s| !s.is_empty()) else {
        return region.clone();
    };
    if !target_hour.is_finite() {
        return region.clone();
    }

    let h = target_hour.rem_euclid(24.0);
    let mut best = &slots[0];
    let mut best_diff = f64::INFINITY;

    for slot in slots {
        if !slot.hour_wib.is_finite() {
            continue;
        }
        let raw_diff = (slot.hour_wib.rem_euclid(24.0) - h).abs();
        let diff = raw_diff.min(24.0 - raw_diff);
        if diff < best_diff {
            best_diff = diff;
            best = slot;
        }
    }

    if best_diff > SLOT_MATCH_MAX_HOURS {
        return region.clone();
    }

    let mut out = region.clone();
    out.condition = best.condition.clone();
    out.weather_code = best.weather_code;
    out.temp_c = best.temp_c;
    out.humidity_pct = best.humidity_pct;
    out.is_raining = best.is_raining;
    out.is_heavy_rain = best.is_heavy_rain;
    out.observed_at = Some(best.local_datetime.clone());
    out
}

#[derive(Debug, Clone)]
struct CacheEntry {
    stored_at: Instant,
    context: LiveContext,
}

#[derive(Debug, Clone)]
struct KecamatanCacheEntry {
    stored_at: Instant,
    ttl: Duration,
    weather: Option<RegionWeather>,
}

#[derive(Clone)]
pub struct LiveContextService {
    client: reqwest::Client,
    bmkg_base_url: String,
    region_urls: Vec<(JakartaRegionId, String)>,
    petabencana_url: String,
    nowcast_rss_url: Option<String>,
    pub kecamatan_data: Arc<KecamatanData>,
    cache: Arc<RwLock<Option<CacheEntry>>>,
    main_fetch_lock: Arc<Mutex<()>>,
    force_refresh_cooldown: Duration,
    kecamatan_cache: Arc<RwLock<HashMap<String, KecamatanCacheEntry>>>,
    in_flight_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
}

impl LiveContextService {
    pub fn new() -> Self {
        Self::with_kecamatan(Arc::new(KecamatanData::empty()))
    }

    pub fn with_kecamatan(kecamatan_data: Arc<KecamatanData>) -> Self {
        let region_urls = JakartaRegionId::ALL
            .into_iter()
            .map(|id| (id, format!("{BMKG_BASE_URL}?adm4={}", id.adm4())))
            .collect();
        Self::with_all_urls_and_kecamatan(
            BMKG_BASE_URL.to_string(),
            region_urls,
            PETABENCANA_FLOODS_URL.to_string(),
            Some(BMKG_NOWCAST_RSS_URL.to_string()),
            kecamatan_data,
        )
    }

    pub fn with_urls(bmkg_url: String, petabencana_url: String) -> Self {
        Self::with_all_urls_and_kecamatan(
            bmkg_url.clone(),
            vec![(JakartaRegionId::Pusat, bmkg_url)],
            petabencana_url,
            None,
            Arc::new(KecamatanData::empty()),
        )
    }

    pub fn with_all_urls(
        region_urls: Vec<(JakartaRegionId, String)>,
        petabencana_url: String,
        nowcast_rss_url: Option<String>,
    ) -> Self {
        Self::with_all_urls_and_kecamatan(
            BMKG_BASE_URL.to_string(),
            region_urls,
            petabencana_url,
            nowcast_rss_url,
            Arc::new(KecamatanData::empty()),
        )
    }

    pub fn with_all_urls_and_kecamatan(
        bmkg_base_url: String,
        region_urls: Vec<(JakartaRegionId, String)>,
        petabencana_url: String,
        nowcast_rss_url: Option<String>,
        kecamatan_data: Arc<KecamatanData>,
    ) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(LIVE_TIMEOUT_SECS))
            .user_agent(LIVE_USER_AGENT)
            .redirect(upstream_redirect_policy())
            .build()
            .unwrap_or_else(|err| {
                tracing::warn!(error = %err, "failed to build custom reqwest client; using default");
                reqwest::Client::new()
            });
        Self {
            client,
            bmkg_base_url,
            region_urls,
            petabencana_url,
            nowcast_rss_url,
            kecamatan_data,
            cache: Arc::new(RwLock::new(None)),
            main_fetch_lock: Arc::new(Mutex::new(())),
            force_refresh_cooldown: Duration::from_secs(FORCE_REFRESH_COOLDOWN_SECS),
            kecamatan_cache: Arc::new(RwLock::new(HashMap::new())),
            in_flight_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[cfg(test)]
    pub fn with_force_refresh_cooldown(mut self, cooldown: Duration) -> Self {
        self.force_refresh_cooldown = cooldown;
        self
    }

    /// Non-blocking cache read for `POST /api/route` (never waits on external HTTP calls).
    pub async fn get_cached_only(&self) -> Option<LiveContext> {
        let guard = self.cache.read().await;
        let entry = guard.as_ref()?;
        if is_entry_fresh(entry) {
            Some(entry.context.clone())
        } else {
            None
        }
    }

    /// Non-blocking lookup of already-cached per-kecamatan weather entries (never blocks on BMKG).
    pub async fn get_cached_kecamatan_only(
        &self,
        ids: &[String],
    ) -> BTreeMap<String, RegionWeather> {
        let guard = self.kecamatan_cache.read().await;
        let mut out = BTreeMap::new();
        for id in ids {
            let Some(entry_meta) = self.kecamatan_data.get_mainland(id) else {
                continue;
            };
            if let Some(cached) = guard.get(&entry_meta.adm4) {
                if cached.stored_at.elapsed() < cached.ttl {
                    if let Some(rw) = cached.weather.as_ref() {
                        out.insert(entry_meta.id.clone(), rw.clone());
                    }
                }
            }
        }
        out
    }

    /// Seed the in-memory cache (used by tests to verify cache-only routing enrichment).
    pub async fn set_cached(&self, context: LiveContext) {
        if let Some(kec_map) = context.kecamatan_weather.as_ref() {
            let mut kguard = self.kecamatan_cache.write().await;
            for (kid, rw) in kec_map {
                let adm4 = rw
                    .adm4
                    .clone()
                    .or_else(|| self.kecamatan_data.get(kid).map(|e| e.adm4.clone()));
                if let Some(code) = adm4 {
                    kguard.insert(
                        code,
                        KecamatanCacheEntry {
                            stored_at: Instant::now(),
                            ttl: Duration::from_secs(LIVE_CACHE_TTL_SECS),
                            weather: Some(rw.clone()),
                        },
                    );
                }
            }
        }
        let mut guard = self.cache.write().await;
        *guard = Some(CacheEntry {
            stored_at: Instant::now(),
            context,
        });
    }

    /// Fetch live context (5 kota anchors + 24h floods + DKI-only alerts) plus up to 5 on-demand kecamatan.
    pub async fn get_or_fetch_with_kecamatan(
        &self,
        force: bool,
        requested_ids: &[String],
    ) -> LiveContext {
        let mut ctx = self.get_or_fetch(force).await;
        if !requested_ids.is_empty() && !self.kecamatan_data.is_empty() {
            let kec_map = self.fetch_kecamatan_on_demand(requested_ids, force).await;
            if !kec_map.is_empty() {
                ctx.kecamatan_weather = Some(kec_map);
            }
        }
        ctx
    }

    /// On-demand per-kecamatan weather fetch with 15-min per-ADM4 TTL cache, in-flight dedupe,
    /// HTTP 429 backoff, and strict `MAX_KECAMATAN_PER_REQUEST = 5` cap.
    pub async fn fetch_kecamatan_on_demand(
        &self,
        requested_ids: &[String],
        force: bool,
    ) -> BTreeMap<String, RegionWeather> {
        let mut unique_entries: Vec<KecamatanEntry> = Vec::new();
        for raw_id in requested_ids {
            let trimmed = raw_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some(entry) = self.kecamatan_data.get_mainland(trimmed) else {
                continue;
            };
            if unique_entries.iter().any(|e| e.adm4 == entry.adm4) {
                continue;
            }
            unique_entries.push(entry.clone());
            if unique_entries.len() >= MAX_KECAMATAN_PER_REQUEST {
                break;
            }
        }

        if unique_entries.is_empty() {
            return BTreeMap::new();
        }

        let mut handles = Vec::with_capacity(unique_entries.len());
        for entry in unique_entries {
            let svc = self.clone();
            handles.push(tokio::spawn(async move {
                let rw = svc.fetch_single_kecamatan(&entry, force).await;
                (entry.id, rw)
            }));
        }

        let mut out = BTreeMap::new();
        for handle in handles {
            if let Ok((id, Some(rw))) = handle.await {
                out.insert(id, rw);
            }
        }
        out
    }

    async fn fetch_single_kecamatan(
        &self,
        entry: &KecamatanEntry,
        force: bool,
    ) -> Option<RegionWeather> {
        {
            let guard = self.kecamatan_cache.read().await;
            if let Some(cached) = guard.get(&entry.adm4) {
                if can_reuse_cached(
                    cached.stored_at.elapsed(),
                    cached.ttl,
                    force,
                    self.force_refresh_cooldown,
                ) {
                    return cached.weather.clone();
                }
            }
        }

        // Per-ADM4 async mutex deduplicates concurrent fetches for the same kecamatan without blocking others.
        let lock = {
            let mut map = self.in_flight_locks.lock().await;
            map.entry(entry.adm4.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _inflight_guard = lock.lock().await;

        {
            let guard = self.kecamatan_cache.read().await;
            if let Some(cached) = guard.get(&entry.adm4) {
                if can_reuse_cached(
                    cached.stored_at.elapsed(),
                    cached.ttl,
                    force,
                    self.force_refresh_cooldown,
                ) {
                    return cached.weather.clone();
                }
            }
        }

        let url = if self.bmkg_base_url.contains('?') {
            format!("{}&adm4={}", self.bmkg_base_url, entry.adm4)
        } else {
            format!("{}?adm4={}", self.bmkg_base_url, entry.adm4)
        };
        let kota = entry.kota_region_id().unwrap_or(JakartaRegionId::Pusat);

        let (weather, ttl) = match fetch_bmkg_kecamatan(&self.client, entry, kota, &url).await {
            Ok(rw) => (Some(rw), Duration::from_secs(LIVE_CACHE_TTL_SECS)),
            Err((err, retry_after)) => {
                tracing::debug!(adm4 = %entry.adm4, error = %err, "kecamatan BMKG fetch skipped");
                let backoff = retry_after.unwrap_or(OFFLINE_CACHE_TTL_SECS).clamp(30, 180);
                (None, Duration::from_secs(backoff))
            }
        };

        let mut guard = self.kecamatan_cache.write().await;
        guard.insert(
            entry.adm4.clone(),
            KecamatanCacheEntry {
                stored_at: Instant::now(),
                ttl,
                weather: weather.clone(),
            },
        );
        weather
    }

    /// Return fresh cached live context or fetch 5 BMKG regions + PetaBencana + DKI-only Nowcast RSS/CAP concurrently (6s timeout).
    /// Never panics and never fabricates rain, floods, or storm alerts when offline.
    pub async fn get_or_fetch(&self, force: bool) -> LiveContext {
        {
            let guard = self.cache.read().await;
            if let Some(entry) = guard.as_ref() {
                if can_reuse_cached(
                    entry.stored_at.elapsed(),
                    entry_ttl(entry),
                    force,
                    self.force_refresh_cooldown,
                ) {
                    return entry.context.clone();
                }
            }
        }

        // Coalesce concurrent cold-cache and forced refreshes into a single upstream fetch.
        let _main_guard = self.main_fetch_lock.lock().await;

        {
            let guard = self.cache.read().await;
            if let Some(entry) = guard.as_ref() {
                if can_reuse_cached(
                    entry.stored_at.elapsed(),
                    entry_ttl(entry),
                    force,
                    self.force_refresh_cooldown,
                ) {
                    return entry.context.clone();
                }
            }
        }

        let (regions_res, pb_res, alerts_res) = tokio::join!(
            self.fetch_all_regions(),
            self.fetch_petabencana_floods(),
            self.fetch_nowcast_alerts(),
        );

        let mut errors = Vec::new();
        let (regions_map, region_errors) = regions_res;
        errors.extend(region_errors);

        let weather = regions_map
            .get(&JakartaRegionId::Pusat)
            .map(region_to_live_weather);
        let regions = (!regions_map.is_empty()).then_some(regions_map);

        let floods = match pb_res {
            Ok(f) => Some(f),
            Err(err) => {
                errors.push(format!("PetaBencana: {err}"));
                None
            }
        };

        let alerts = match alerts_res {
            Ok(opt_list) => opt_list,
            Err(err) => {
                errors.push(format!("BMKG nowcast: {err}"));
                Some(Vec::new())
            }
        };

        let any_available = weather.as_ref().is_some_and(|w| w.available)
            || regions.is_some()
            || floods.as_ref().is_some_and(|f| f.available);

        let context = LiveContext {
            source: if any_available {
                LiveContextSource::Backend
            } else {
                LiveContextSource::Offline
            },
            fetched_at: Some(now_iso_utc()),
            weather,
            floods,
            regions,
            kecamatan_weather: None,
            alerts,
            errors: if errors.is_empty() {
                None
            } else {
                Some(errors)
            },
        };

        let mut guard = self.cache.write().await;
        *guard = Some(CacheEntry {
            stored_at: Instant::now(),
            context: context.clone(),
        });

        context
    }

    async fn fetch_all_regions(&self) -> (BTreeMap<JakartaRegionId, RegionWeather>, Vec<String>) {
        let mut handles = Vec::with_capacity(self.region_urls.len());
        for (id, url) in &self.region_urls {
            let client = self.client.clone();
            let id = *id;
            let url = url.clone();
            handles.push(tokio::spawn(async move {
                (id, fetch_bmkg_region(&client, id, &url).await)
            }));
        }

        let mut regions = BTreeMap::new();
        let mut errors = Vec::new();
        let multi = self.region_urls.len() > 1;
        for handle in handles {
            match handle.await {
                Ok((id, Ok(rw))) => {
                    regions.insert(id, rw);
                }
                Ok((id, Err(err))) => {
                    if multi {
                        errors.push(format!("BMKG {}: {err}", id.as_str()));
                    } else {
                        errors.push(format!("BMKG: {err}"));
                    }
                }
                Err(_) => errors.push("BMKG: task failed".to_string()),
            }
        }
        (regions, errors)
    }

    async fn fetch_petabencana_floods(&self) -> Result<LiveFloods, String> {
        let resp = self
            .client
            .get(&self.petabencana_url)
            .send()
            .await
            .map_err(concise_reqwest_err)?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        let body: serde_json::Value = read_json_limited(resp, MAX_UPSTREAM_BODY_BYTES).await?;
        parse_petabencana_floods(&body)
    }

    async fn fetch_nowcast_alerts(&self) -> Result<Option<Vec<WeatherAlert>>, String> {
        let Some(rss_url) = self.nowcast_rss_url.as_deref() else {
            return Ok(None);
        };
        let resp = self
            .client
            .get(rss_url)
            .send()
            .await
            .map_err(concise_reqwest_err)?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        let rss_xml = read_text_limited(resp, MAX_UPSTREAM_BODY_BYTES)
            .await
            .map_err(|err| {
                if err == "response too large" {
                    err
                } else {
                    "invalid XML".to_string()
                }
            })?;
        let dki_items = parse_jakarta_nowcast_rss_items(&rss_xml);
        if dki_items.is_empty() {
            return Ok(Some(Vec::new()));
        }

        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let mut cap_handles = Vec::new();
        for (idx, item) in dki_items
            .into_iter()
            .take(MAX_NOWCAST_CAP_FETCHES)
            .enumerate()
        {
            // Only follow official BMKG CAP links to avoid unintended redirects/SSRF.
            if !item.link.starts_with("https://www.bmkg.go.id/") {
                continue;
            }
            let client = self.client.clone();
            let kec_data = Arc::clone(&self.kecamatan_data);
            cap_handles.push(tokio::spawn(async move {
                let resp = client.get(&item.link).send().await.ok()?;
                if !resp.status().is_success() {
                    return None;
                }
                let cap_xml = read_text_limited(resp, MAX_UPSTREAM_BODY_BYTES)
                    .await
                    .ok()?;
                parse_cap_alert_with_allowlist(
                    &cap_xml,
                    &format!("bmkg-nowcast-{idx}"),
                    &item.title,
                    now_secs,
                    &kec_data,
                )
            }));
        }

        let mut alerts = Vec::new();
        for handle in cap_handles {
            if let Ok(Some(alert)) = handle.await {
                alerts.push(alert);
            }
        }
        Ok(Some(alerts))
    }
}

async fn fetch_bmkg_kecamatan(
    client: &reqwest::Client,
    entry: &KecamatanEntry,
    kota: JakartaRegionId,
    url: &str,
) -> Result<RegionWeather, (String, Option<u64>)> {
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| (concise_reqwest_err(e), None))?;
    if !resp.status().is_success() {
        let retry_after = resp
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());
        return Err((format!("HTTP {}", resp.status().as_u16()), retry_after));
    }
    let body: serde_json::Value = read_json_limited(resp, MAX_UPSTREAM_BODY_BYTES)
        .await
        .map_err(|e| (e, None))?;
    let mut rw = parse_bmkg_region_weather(&body, kota).map_err(|e| (e, None))?;
    rw.area_name = entry.name.clone();
    rw.lat = entry.lat;
    rw.lng = entry.lng;
    rw.kecamatan_id = Some(entry.id.clone());
    rw.kecamatan_name = Some(entry.name.clone());
    rw.kota = Some(kota);
    rw.adm4 = Some(entry.adm4.clone());
    Ok(rw)
}

async fn fetch_bmkg_region(
    client: &reqwest::Client,
    id: JakartaRegionId,
    url: &str,
) -> Result<RegionWeather, String> {
    let resp = client.get(url).send().await.map_err(concise_reqwest_err)?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let body: serde_json::Value = read_json_limited(resp, MAX_UPSTREAM_BODY_BYTES).await?;
    parse_bmkg_region_weather(&body, id)
}

fn region_to_live_weather(rw: &RegionWeather) -> LiveWeather {
    LiveWeather {
        available: true,
        provider: "BMKG".to_string(),
        area_name: rw.area_name.clone(),
        condition: rw.condition.clone(),
        weather_code: rw.weather_code,
        temp_c: rw.temp_c,
        humidity_pct: rw.humidity_pct,
        is_raining: rw.is_raining,
        is_heavy_rain: rw.is_heavy_rain,
        observed_at: rw.observed_at.clone(),
        attribution: "BMKG".to_string(),
    }
}

impl Default for LiveContextService {
    fn default() -> Self {
        Self::new()
    }
}

fn is_allowed_upstream_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let allowed_https = url.scheme() == "https"
        && ALLOWED_UPSTREAM_HOSTS
            .iter()
            .any(|&allowed| host.eq_ignore_ascii_case(allowed));
    #[cfg(test)]
    {
        allowed_https
            || (matches!(url.scheme(), "http" | "https")
                && matches!(host, "127.0.0.1" | "localhost"))
    }
    #[cfg(not(test))]
    {
        allowed_https
    }
}

fn upstream_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_UPSTREAM_REDIRECTS {
            return attempt.stop();
        }
        if is_allowed_upstream_url(attempt.url()) {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

async fn read_body_limited(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err("response too large".to_string());
        }
    }
    let cap = resp
        .content_length()
        .map(|n| (n as usize).min(max_bytes))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(cap);
    while let Some(chunk) = resp.chunk().await.map_err(concise_reqwest_err)? {
        if chunk.len() > max_bytes.saturating_sub(buf.len()) {
            return Err("response too large".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn read_text_limited(resp: reqwest::Response, max_bytes: usize) -> Result<String, String> {
    let bytes = read_body_limited(resp, max_bytes).await?;
    String::from_utf8(bytes).map_err(|_| "invalid UTF-8".to_string())
}

async fn read_json_limited<T: serde::de::DeserializeOwned>(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<T, String> {
    let bytes = read_body_limited(resp, max_bytes).await?;
    serde_json::from_slice(&bytes).map_err(|_| "invalid JSON".to_string())
}

fn entry_ttl(entry: &CacheEntry) -> Duration {
    if entry.context.source == LiveContextSource::Offline {
        Duration::from_secs(OFFLINE_CACHE_TTL_SECS)
    } else {
        Duration::from_secs(LIVE_CACHE_TTL_SECS)
    }
}

fn is_entry_fresh(entry: &CacheEntry) -> bool {
    entry.stored_at.elapsed() < entry_ttl(entry)
}

fn can_reuse_cached(
    elapsed: Duration,
    ttl: Duration,
    force: bool,
    force_cooldown: Duration,
) -> bool {
    if force {
        elapsed < force_cooldown
    } else {
        elapsed < ttl
    }
}

fn concise_reqwest_err(err: reqwest::Error) -> String {
    if err.is_timeout() {
        "Request timed out".to_string()
    } else if err.is_connect() {
        "Connection failed".to_string()
    } else {
        "Network error".to_string()
    }
}

#[derive(Debug, Deserialize)]
struct BmkgSlot {
    datetime: Option<String>,
    local_datetime: Option<String>,
    t: Option<f64>,
    hu: Option<f64>,
    weather: Option<i32>,
    weather_desc: Option<String>,
    weather_desc_en: Option<String>,
}

fn clean_area_name(raw: Option<&str>) -> String {
    let Some(s) = raw else {
        return "Jakarta Pusat".to_string();
    };
    let trimmed = s.trim();
    let stripped = trimmed
        .strip_prefix("Kota Adm.")
        .or_else(|| trimmed.strip_prefix("kota adm."))
        .or_else(|| trimmed.strip_prefix("KOTA ADM."))
        .unwrap_or(trimmed)
        .trim();
    if stripped.is_empty() {
        "Jakarta".to_string()
    } else {
        stripped.to_string()
    }
}

fn classify_bmkg_slot(slot: &BmkgSlot) -> (String, Option<i32>, bool, bool) {
    let weather_code = slot.weather;
    let desc_en = slot.weather_desc_en.as_deref().unwrap_or("").trim();
    let desc_id = slot.weather_desc.as_deref().unwrap_or("").trim();
    let condition = if !desc_en.is_empty() {
        desc_en.to_string()
    } else if !desc_id.is_empty() {
        desc_id.to_string()
    } else {
        "Unknown".to_string()
    };

    let combined = format!("{desc_en} {desc_id}").to_ascii_lowercase();
    let is_heavy_rain = matches!(weather_code, Some(63 | 95 | 97))
        || combined.contains("heavy rain")
        || combined.contains("thunder")
        || combined.contains("lebat")
        || combined.contains("petir");
    let is_raining = is_heavy_rain
        || matches!(weather_code, Some(60 | 61 | 80))
        || combined.contains("rain")
        || combined.contains("shower")
        || combined.contains("drizzle")
        || combined.contains("hujan")
        || combined.contains("gerimis");
    (condition, weather_code, is_raining, is_heavy_rain)
}

fn parse_hour_wib_from_slot(slot: &BmkgSlot) -> f64 {
    if let Some(local) = slot.local_datetime.as_deref() {
        let s = local.trim();
        if s.len() >= 16 {
            if let (Ok(hh), Ok(mm)) = (s[11..13].parse::<u32>(), s[14..16].parse::<u32>()) {
                return (((hh as f64) + (mm as f64) / 60.0) * 100.0).round() / 100.0;
            }
        }
    }
    if let Some(utc_secs) = slot.datetime.as_deref().and_then(parse_iso_utc_secs) {
        let wib = (utc_secs + 7 * 3600).rem_euclid(86_400);
        let hh = wib / 3600;
        let mm = (wib % 3600) / 60;
        return (((hh as f64) + (mm as f64) / 60.0) * 100.0).round() / 100.0;
    }
    0.0
}

pub fn parse_bmkg_weather(body: &serde_json::Value) -> Result<LiveWeather, String> {
    let rw = parse_bmkg_region_weather(body, JakartaRegionId::Pusat)?;
    Ok(region_to_live_weather(&rw))
}

pub fn parse_bmkg_region_weather(
    body: &serde_json::Value,
    region_id: JakartaRegionId,
) -> Result<RegionWeather, String> {
    let lokasi = body.get("lokasi");
    let raw_area = lokasi
        .and_then(|l| l.get("kotkab").and_then(|v| v.as_str()))
        .or_else(|| lokasi.and_then(|l| l.get("kecamatan").and_then(|v| v.as_str())))
        .or_else(|| lokasi.and_then(|l| l.get("desa").and_then(|v| v.as_str())));
    let area_name = if raw_area.is_some() {
        clean_area_name(raw_area)
    } else {
        region_id.area_name().to_string()
    };

    let buckets = body
        .get("data")
        .and_then(|d| d.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("cuaca"))
        .and_then(|c| c.as_array())
        .ok_or_else(|| "BMKG payload missing forecast slots".to_string())?;

    let mut slots: Vec<BmkgSlot> = Vec::new();
    for day_bucket in buckets {
        if let Some(arr) = day_bucket.as_array() {
            for item in arr {
                if let Ok(slot) = serde_json::from_value::<BmkgSlot>(item.clone()) {
                    slots.push(slot);
                }
            }
        }
    }

    if slots.is_empty() {
        return Err("BMKG payload missing forecast slots".to_string());
    }

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let mut chosen_idx = 0usize;
    let mut best_diff = i64::MAX;
    for (idx, slot) in slots.iter().enumerate() {
        if let Some(dt) = slot.datetime.as_deref().and_then(parse_iso_utc_secs) {
            let diff = (dt - now_secs).abs();
            if diff < best_diff {
                best_diff = diff;
                chosen_idx = idx;
            }
        }
    }

    let chosen = &slots[chosen_idx];
    let (condition, weather_code, is_raining, is_heavy_rain) = classify_bmkg_slot(chosen);
    let (lat, lng) = region_id.lat_lng();

    let forecast_slots: Vec<RegionForecastSlot> = slots
        .iter()
        .skip(chosen_idx)
        .take(MAX_FORECAST_SLOTS)
        .map(|s| {
            let (cond, code, rain, heavy) = classify_bmkg_slot(s);
            RegionForecastSlot {
                local_datetime: s
                    .local_datetime
                    .clone()
                    .or_else(|| s.datetime.clone())
                    .unwrap_or_default(),
                hour_wib: parse_hour_wib_from_slot(s),
                condition: cond,
                weather_code: code,
                temp_c: s.t.filter(|v| v.is_finite()),
                humidity_pct: s.hu.filter(|v| v.is_finite()),
                is_raining: rain,
                is_heavy_rain: heavy,
            }
        })
        .collect();

    Ok(RegionWeather {
        id: region_id,
        area_name,
        lat,
        lng,
        condition,
        weather_code,
        temp_c: chosen.t.filter(|v| v.is_finite()),
        humidity_pct: chosen.hu.filter(|v| v.is_finite()),
        is_raining,
        is_heavy_rain,
        observed_at: chosen
            .local_datetime
            .clone()
            .or_else(|| chosen.datetime.clone()),
        slots: (!forecast_slots.is_empty()).then_some(forecast_slots),
        kecamatan_id: None,
        kecamatan_name: None,
        kota: Some(region_id),
        adm4: None,
    })
}

/// Pure-Rust RSS 2.0 item parsed from BMKG nowcast feed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NowcastRssItem {
    pub title: String,
    pub description: String,
    pub link: String,
}

fn decode_xml_entities(input: &str) -> String {
    let mut out = input.replace("&amp;", "&");
    out = out.replace("&lt;", "<");
    out = out.replace("&gt;", ">");
    out = out.replace("&quot;", "\"");
    out = out.replace("&apos;", "'");
    out = out.replace("&#39;", "'");
    out
}

fn extract_xml_tag(block: &str, tag: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let open_needle = format!("<{tag}");
    let mut search_from = 0usize;
    while let Some(rel) = lower[search_from..].find(&open_needle) {
        let start = search_from + rel;
        let after_name = start + open_needle.len();
        let next_ch = lower.as_bytes().get(after_name).copied();
        if !matches!(next_ch, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')) {
            search_from = after_name;
            continue;
        }
        let gt = lower[after_name..].find('>')? + after_name;
        let close_needle = format!("</{tag}>");
        let end = lower[gt + 1..].find(&close_needle)? + gt + 1;
        let raw = block[gt + 1..end].trim();
        let stripped = raw
            .strip_prefix("<![CDATA[")
            .and_then(|s| s.strip_suffix("]]>"))
            .unwrap_or(raw)
            .trim();
        return Some(decode_xml_entities(stripped));
    }
    None
}

fn extract_all_xml_tags(block: &str, tag: &str) -> Vec<String> {
    let lower = block.to_ascii_lowercase();
    let open_needle = format!("<{tag}");
    let close_needle = format!("</{tag}>");
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find(&open_needle) {
        let start = cursor + rel;
        let after_name = start + open_needle.len();
        let next_ch = lower.as_bytes().get(after_name).copied();
        if !matches!(next_ch, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')) {
            cursor = after_name;
            continue;
        }
        let Some(gt_rel) = lower[after_name..].find('>') else {
            break;
        };
        let gt = after_name + gt_rel;
        let Some(end_rel) = lower[gt + 1..].find(&close_needle) else {
            break;
        };
        let end = gt + 1 + end_rel;
        let raw = block[gt + 1..end].trim();
        let stripped = raw
            .strip_prefix("<![CDATA[")
            .and_then(|s| s.strip_suffix("]]>"))
            .unwrap_or(raw)
            .trim();
        out.push(decode_xml_entities(stripped));
        cursor = end + close_needle.len();
    }
    out
}

/// Match only RSS items whose `<title>` explicitly targets Jakarta (never Jabar/Banten alerts
/// that merely mention "dapat meluas ke ... Jakarta" inside `<description>`).
pub fn parse_jakarta_nowcast_rss_items(rss_xml: &str) -> Vec<NowcastRssItem> {
    let mut matched = Vec::new();
    for item_xml in extract_all_xml_tags(rss_xml, "item") {
        let title = extract_xml_tag(&item_xml, "title").unwrap_or_default();
        let description = extract_xml_tag(&item_xml, "description").unwrap_or_default();
        let link = extract_xml_tag(&item_xml, "link").unwrap_or_default();
        if title.to_ascii_lowercase().contains("jakarta") && !link.is_empty() {
            matched.push(NowcastRssItem {
                title,
                description,
                link,
            });
        }
    }
    matched
}

fn parse_cap_severity(raw: Option<&str>) -> WeatherAlertSeverity {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("extreme" | "severe") => WeatherAlertSeverity::Severe,
        Some("moderate") => WeatherAlertSeverity::Moderate,
        _ => WeatherAlertSeverity::Minor,
    }
}

fn parse_cap_polygon(raw: &str) -> Option<Vec<Coord>> {
    let mut ring = Vec::new();
    for pair in raw.split_whitespace() {
        let mut parts = pair.split(',');
        let lat: f64 = parts.next()?.trim().parse().ok()?;
        let lng: f64 = parts.next()?.trim().parse().ok()?;
        if lat.is_finite()
            && lng.is_finite()
            && (-90.0..=90.0).contains(&lat)
            && (-180.0..=180.0).contains(&lng)
        {
            // CAP uses `lat,lon`; GeoJSON/DipJKT uses `[lng, lat]`.
            ring.push([lng, lat]);
        }
    }
    (ring.len() >= 3).then_some(ring)
}

fn ring_overlaps_dki_bounds(ring: &[Coord]) -> bool {
    let mut min_lng = f64::INFINITY;
    let mut max_lng = f64::NEG_INFINITY;
    let mut min_lat = f64::INFINITY;
    let mut max_lat = f64::NEG_INFINITY;
    for &[lng, lat] in ring {
        min_lng = min_lng.min(lng);
        max_lng = max_lng.max(lng);
        min_lat = min_lat.min(lat);
        max_lat = max_lat.max(lat);
    }
    max_lng >= JAKARTA_MIN_LNG
        && min_lng <= JAKARTA_MAX_LNG
        && max_lat >= JAKARTA_MIN_LAT
        && min_lat <= JAKARTA_MAX_LAT
}

fn parse_kecamatan_list_slice(slice: &str) -> Vec<String> {
    let trimmed = slice.trim().trim_end_matches('.');
    let mut out = Vec::new();
    for chunk in trimmed.split([',', ';', ':']) {
        let piece = chunk.trim();
        for sub in piece.split(" dan ") {
            let sub = sub
                .trim()
                .strip_prefix("dan ")
                .or_else(|| sub.trim().strip_prefix("DAN "))
                .unwrap_or(sub.trim());
            let cleaned = sub
                .trim()
                .trim_matches(|c: char| !c.is_alphanumeric() && c != ' ' && c != '-' && c != '.');
            let cleaned = cleaned.trim();
            if cleaned.len() < 3 {
                continue;
            }
            let normalized = cleaned.to_string();
            if !out
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(&normalized))
            {
                out.push(normalized);
            }
        }
    }
    out
}

fn split_cap_kecamatan_sections(description: &str) -> (Vec<String>, Vec<String>) {
    let lower = description.to_ascii_lowercase();
    let extract_after = |needle: &str, extra_stoppers: &[&str]| -> Vec<String> {
        let Some(pos) = lower.find(needle) else {
            return Vec::new();
        };
        let tail = &description[pos + needle.len()..];
        let tail_lower = tail.to_ascii_lowercase();
        let mut end = tail.len();
        for stopper in extra_stoppers.iter().copied().chain([
            " kondisi ini",
            " berlaku",
            ". ",
            ".\n",
            ".\r",
            "(",
        ]) {
            if let Some(s_pos) = tail_lower.find(stopper) {
                end = end.min(s_pos);
            }
        }
        parse_kecamatan_list_slice(&tail[..end])
    };

    let primary = extract_after(
        "khususnya di ",
        &[" dan dapat meluas", "dapat meluas ke ", " dan dapat"],
    );
    let spread = extract_after("dapat meluas ke ", &[" dan dapat"]);
    (primary, spread)
}

/// Extract primary kecamatan names appearing after `"khususnya di "` in BMKG CAP description text.
pub fn extract_kecamatan_from_description(description: &str) -> Vec<String> {
    split_cap_kecamatan_sections(description).0
}

fn filter_to_dki_allowlist(
    raw_list: &[String],
    kecamatan_data: &KecamatanData,
    affected_kota: &mut Vec<JakartaRegionId>,
) -> Vec<String> {
    if kecamatan_data.is_empty() {
        return raw_list.to_vec();
    }
    let mut out = Vec::new();
    for raw in raw_list {
        let Some((canonical, kota_opt)) = kecamatan_data.match_dki_kecamatan(raw) else {
            continue;
        };
        if !out.iter().any(|existing: &String| existing == &canonical) {
            out.push(canonical);
        }
        if let Some(kota) = kota_opt {
            if !affected_kota.contains(&kota) {
                affected_kota.push(kota);
            }
        }
    }
    out
}

pub fn parse_cap_alert(
    cap_xml: &str,
    fallback_id: &str,
    fallback_title: &str,
    now_secs: i64,
) -> Option<WeatherAlert> {
    parse_cap_alert_with_allowlist(
        cap_xml,
        fallback_id,
        fallback_title,
        now_secs,
        &KecamatanData::empty(),
    )
}

pub fn parse_cap_alert_with_allowlist(
    cap_xml: &str,
    fallback_id: &str,
    fallback_title: &str,
    now_secs: i64,
    kecamatan_data: &KecamatanData,
) -> Option<WeatherAlert> {
    let expires_at = extract_xml_tag(cap_xml, "expires").filter(|s| !s.trim().is_empty());
    if let Some(exp_secs) = expires_at.as_deref().and_then(parse_iso_utc_secs) {
        if exp_secs < now_secs {
            return None;
        }
    }

    let id = extract_xml_tag(cap_xml, "identifier")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_id.to_string());
    let title = extract_xml_tag(cap_xml, "headline")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_title.to_string());
    let event = extract_xml_tag(cap_xml, "event")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| title.clone());
    let severity = parse_cap_severity(extract_xml_tag(cap_xml, "severity").as_deref());
    let description = extract_xml_tag(cap_xml, "description").unwrap_or_default();

    let (raw_primary, raw_spread) = split_cap_kecamatan_sections(&description);
    let mut affected_kota = Vec::new();
    let primary = filter_to_dki_allowlist(&raw_primary, kecamatan_data, &mut affected_kota);
    let spread = filter_to_dki_allowlist(&raw_spread, kecamatan_data, &mut affected_kota);
    let kecamatan = if !primary.is_empty() {
        primary.clone()
    } else {
        spread.clone()
    };

    let all_polygons: Vec<Vec<Coord>> = extract_all_xml_tags(cap_xml, "polygon")
        .into_iter()
        .filter_map(|p| parse_cap_polygon(&p))
        .collect();
    let polygons: Vec<Vec<Coord>> = if kecamatan_data.is_empty() {
        all_polygons
    } else {
        all_polygons
            .into_iter()
            .filter(|ring| ring_overlaps_dki_bounds(ring))
            .collect()
    };

    // Strict DKI filter: never leak Bogor/Depok/Tangerang/Bekasi alerts onto Jakarta routes.
    if !kecamatan_data.is_empty() && kecamatan.is_empty() && polygons.is_empty() {
        return None;
    }

    Some(WeatherAlert {
        id,
        title,
        severity,
        event,
        kecamatan,
        primary_kecamatan: (!primary.is_empty()).then_some(primary),
        spread_kecamatan: (!spread.is_empty()).then_some(spread),
        affected_kota: (!affected_kota.is_empty()).then_some(affected_kota),
        expires_at,
        polygons: (!polygons.is_empty()).then_some(polygons),
    })
}

fn severity_from_state(state: Option<i64>) -> FloodSeverity {
    match state {
        Some(4) => FloodSeverity::Severe,
        Some(3) => FloodSeverity::Moderate,
        Some(2) => FloodSeverity::Minor,
        _ => FloodSeverity::Unknown,
    }
}

fn severity_rank(sev: FloodSeverity) -> i32 {
    match sev {
        FloodSeverity::Severe => 3,
        FloodSeverity::Moderate => 2,
        FloodSeverity::Minor => 1,
        FloodSeverity::Unknown => 0,
    }
}

struct TopoTransform {
    scale: [f64; 2],
    translate: [f64; 2],
}

fn decode_arc(
    arc_index: i64,
    raw_arcs: &[Vec<[f64; 2]>],
    transform: Option<&TopoTransform>,
) -> Vec<Coord> {
    let reversed = arc_index < 0;
    let idx = if reversed {
        (!arc_index) as usize
    } else {
        arc_index as usize
    };
    let Some(arc) = raw_arcs.get(idx) else {
        return Vec::new();
    };
    let mut x = 0.0;
    let mut y = 0.0;
    let mut coords: Vec<Coord> = arc
        .iter()
        .map(|pt| {
            if let Some(tr) = transform {
                x += pt[0];
                y += pt[1];
                [
                    x * tr.scale[0] + tr.translate[0],
                    y * tr.scale[1] + tr.translate[1],
                ]
            } else {
                [pt[0], pt[1]]
            }
        })
        .collect();
    if reversed {
        coords.reverse();
    }
    coords
}

fn decode_ring(
    arc_indices: &[i64],
    raw_arcs: &[Vec<[f64; 2]>],
    transform: Option<&TopoTransform>,
) -> Vec<Coord> {
    let mut ring = Vec::new();
    for &arc_idx in arc_indices {
        let seg = decode_arc(arc_idx, raw_arcs, transform);
        for (i, pt) in seg.into_iter().enumerate() {
            if i == 0 && !ring.is_empty() {
                continue;
            }
            ring.push(pt);
        }
    }
    ring
}

fn ring_centroid_and_radius(ring: &[Coord]) -> (f64, f64, f64) {
    if ring.is_empty() {
        return (106.8456, -6.2088, 0.25);
    }
    let unique_count = if ring.len() > 1 && ring[0] == ring[ring.len() - 1] {
        ring.len() - 1
    } else {
        ring.len()
    };
    let mut sum_lng = 0.0;
    let mut sum_lat = 0.0;
    for pt in ring.iter().take(unique_count) {
        sum_lng += pt[0];
        sum_lat += pt[1];
    }
    let lng = sum_lng / (unique_count as f64);
    let lat = sum_lat / (unique_count as f64);
    let mut max_meters = 0.0_f64;
    for pt in ring.iter().take(unique_count) {
        max_meters = max_meters.max(haversine_meters([lng, lat], *pt));
    }
    let rounded_lng = (lng * 1e6).round() / 1e6;
    let rounded_lat = (lat * 1e6).round() / 1e6;
    let radius_km = (((max_meters / 1000.0) * 100.0).round() / 100.0).max(0.25);
    (rounded_lng, rounded_lat, radius_km)
}

fn is_fresh_flood_timestamp(last_updated: Option<&str>, now_secs: i64) -> bool {
    let Some(raw) = last_updated else {
        return false;
    };
    let Some(updated_secs) = parse_iso_utc_secs(raw) else {
        return false;
    };
    let age_secs = now_secs - updated_secs;
    age_secs >= -MAX_FLOOD_FUTURE_SKEW_SECS && age_secs <= (MAX_FLOOD_AGE_SECS as i64)
}

pub fn parse_petabencana_floods(body: &serde_json::Value) -> Result<LiveFloods, String> {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    parse_petabencana_floods_at(body, now_secs)
}

pub fn parse_petabencana_floods_at(
    body: &serde_json::Value,
    now_secs: i64,
) -> Result<LiveFloods, String> {
    if let Some(code) = body.get("statusCode").and_then(|v| v.as_i64()) {
        if code >= 400 {
            return Err(format!("PetaBencana status {code}"));
        }
    }

    let result = body
        .get("result")
        .ok_or_else(|| "PetaBencana payload missing result".to_string())?;
    let geometries = result
        .get("objects")
        .and_then(|o| o.get("output"))
        .and_then(|o| o.get("geometries"))
        .and_then(|g| g.as_array())
        .ok_or_else(|| "PetaBencana payload missing geometries".to_string())?;

    let transform = result.get("transform").and_then(|t| {
        let scale = t.get("scale")?.as_array()?;
        let translate = t.get("translate")?.as_array()?;
        if scale.len() >= 2 && translate.len() >= 2 {
            Some(TopoTransform {
                scale: [scale[0].as_f64()?, scale[1].as_f64()?],
                translate: [translate[0].as_f64()?, translate[1].as_f64()?],
            })
        } else {
            None
        }
    });

    let raw_arcs: Vec<Vec<[f64; 2]>> = result
        .get("arcs")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .map(|arc| {
                    arc.as_array()
                        .map(|pts| {
                            pts.iter()
                                .filter_map(|p| {
                                    let pair = p.as_array()?;
                                    Some([pair.first()?.as_f64()?, pair.get(1)?.as_f64()?])
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                })
                .collect()
        })
        .unwrap_or_default();

    let mut zones = Vec::new();
    let mut max_severity = FloodSeverity::Unknown;

    for (idx, geom) in geometries.iter().enumerate() {
        let props = geom.get("properties");
        let last_updated = props
            .and_then(|p| p.get("last_updated"))
            .and_then(|v| v.as_str());
        if !is_fresh_flood_timestamp(last_updated, now_secs) {
            continue;
        }

        let state = props.and_then(|p| p.get("state")).and_then(|v| v.as_i64());
        let severity = severity_from_state(state);

        let area_name = props
            .and_then(|p| p.get("area_name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty());
        let parent_name = props
            .and_then(|p| p.get("parent_name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty());
        let name = match (area_name, parent_name) {
            (Some(a), Some(b)) => format!("{a}, {b}"),
            (Some(a), None) => a.to_string(),
            (None, Some(b)) => b.to_string(),
            (None, None) => "Active flood area".to_string(),
        };

        let base_id = props
            .and_then(|p| p.get("area_id").or_else(|| p.get("geom_id")))
            .map(|v| match v {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Number(n) => n.to_string(),
                _ => format!("pb-{idx}"),
            })
            .unwrap_or_else(|| format!("pb-{idx}"));

        let geom_type = geom.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let mut poly_list: Vec<Vec<Vec<i64>>> = Vec::new();

        match geom_type {
            "Polygon" => {
                if let Some(rings) = geom.get("arcs").and_then(parse_polygon_arcs) {
                    poly_list.push(rings);
                }
            }
            "MultiPolygon" => {
                if let Some(polys) = geom.get("arcs").and_then(|a| a.as_array()) {
                    for poly in polys {
                        if let Some(rings) = parse_polygon_arcs(poly) {
                            poly_list.push(rings);
                        }
                    }
                }
            }
            _ => {}
        }

        let multi = poly_list.len() > 1;
        for (p_idx, poly_arcs) in poly_list.into_iter().enumerate() {
            let mut rings = Vec::new();
            for ring_arcs in poly_arcs {
                let decoded = decode_ring(&ring_arcs, &raw_arcs, transform.as_ref());
                if decoded.len() >= 3 {
                    rings.push(decoded);
                }
            }
            if rings.is_empty() {
                continue;
            }
            if severity_rank(severity) > severity_rank(max_severity) {
                max_severity = severity;
            }
            let (lng, lat, radius_km) = ring_centroid_and_radius(&rings[0]);
            zones.push(FloodZone {
                id: if multi {
                    format!("{base_id}-{p_idx}")
                } else {
                    base_id.clone()
                },
                name: name.clone(),
                severity,
                lat,
                lng,
                radius_km,
                polygon: Some(rings),
            });
        }
    }

    Ok(LiveFloods {
        available: true,
        provider: "PetaBencana.id".to_string(),
        active_count: zones.len(),
        max_severity,
        zones,
        attribution: "PetaBencana.id".to_string(),
    })
}

fn parse_polygon_arcs(val: &serde_json::Value) -> Option<Vec<Vec<i64>>> {
    let rings = val.as_array()?;
    let parsed = rings
        .iter()
        .filter_map(|ring| {
            let indices = ring
                .as_array()?
                .iter()
                .filter_map(|n| n.as_i64())
                .collect::<Vec<_>>();
            (!indices.is_empty()).then_some(indices)
        })
        .collect::<Vec<_>>();
    (!parsed.is_empty()).then_some(parsed)
}

/// Minimal ISO-8601 UTC/offset parser (`YYYY-MM-DDTHH:MM:SS[.fff][Z|+HH:MM|-HH:MM]`) without extra crates.
fn parse_iso_utc_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b't' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }

    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;

    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }

    let days = days_from_civil(year, month, day);
    let mut total = days * 86_400 + hour * 3600 + minute * 60 + second;

    let mut rest = s.get(19..).unwrap_or("");
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 {
            return None;
        }
        rest = &after_dot[frac_len..];
    }

    if rest.is_empty() || rest == "Z" || rest == "z" {
        return Some(total);
    }

    let sign: i64 = match rest.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let off = &rest[1..];
    let (off_h_str, off_m_str) = if off.len() == 5 && off.as_bytes().get(2) == Some(&b':') {
        (&off[0..2], &off[3..5])
    } else if off.len() == 4 {
        (&off[0..2], &off[2..4])
    } else {
        return None;
    };
    let off_h: i64 = off_h_str.parse().ok()?;
    let off_m: i64 = off_m_str.parse().ok()?;
    if !(0..=23).contains(&off_h) || !(0..=59).contains(&off_m) {
        return None;
    }
    total -= sign * (off_h * 3600 + off_m * 60);

    Some(total)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Howard Hinnant's Gregorian calendar conversion to Unix days since 1970-01-01.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_bmkg_weather_and_detects_rain() {
        let payload = json!({
            "lokasi": { "kotkab": "Kota Adm. Jakarta Pusat" },
            "data": [{
                "cuaca": [[{
                    "datetime": "2026-12-29T12:00:00Z",
                    "local_datetime": "2026-12-29 19:00:00",
                    "t": 26,
                    "hu": 88,
                    "weather": 63,
                    "weather_desc": "Hujan Lebat",
                    "weather_desc_en": "Heavy Rain"
                }]]
            }]
        });
        let w = parse_bmkg_weather(&payload).expect("parse bmkg");
        assert!(w.available);
        assert_eq!(w.area_name, "Jakarta Pusat");
        assert_eq!(w.condition, "Heavy Rain");
        assert!(w.is_raining);
        assert!(w.is_heavy_rain);
        assert_eq!(w.temp_c, Some(26.0));
        assert_eq!(w.humidity_pct, Some(88.0));
    }

    fn sample_flood_payload(geometries: serde_json::Value) -> serde_json::Value {
        json!({
            "statusCode": 200,
            "result": {
                "arcs": [[[106.90, -6.29], [106.91, -6.29], [106.91, -6.27], [106.90, -6.29]]],
                "objects": {
                    "output": {
                        "geometries": geometries
                    }
                }
            }
        })
    }

    #[test]
    fn parses_petabencana_unquantized_and_quantized_topojson() {
        let now_secs = parse_iso_utc_secs("2026-12-30T04:00:00Z").expect("fixed now");
        let payload = sample_flood_payload(json!([{
            "type": "Polygon",
            "arcs": [[0]],
            "properties": {
                "area_id": "317501",
                "area_name": "RT 013",
                "parent_name": "LUBANG BUAYA",
                "state": 2,
                "last_updated": "2026-12-30T02:00:00.000Z"
            }
        }]));
        let f = parse_petabencana_floods_at(&payload, now_secs).expect("parse petabencana");
        assert!(f.available);
        assert_eq!(f.active_count, 1);
        assert_eq!(f.max_severity, FloodSeverity::Minor);
        assert_eq!(f.zones[0].name, "RT 013, LUBANG BUAYA");
        assert_eq!(f.zones[0].polygon.as_ref().unwrap()[0].len(), 4);
    }

    #[test]
    fn filters_stale_missing_malformed_and_skewed_flood_records() {
        let now_secs = parse_iso_utc_secs("2026-12-30T04:00:00Z").expect("fixed now");

        // (a) Zombie 2024 Lubang Buaya record dropped -> available: true, active_count: 0, max_severity: Unknown
        let zombie = sample_flood_payload(json!([{
            "type": "Polygon",
            "arcs": [[0]],
            "properties": {
                "area_id": "317501",
                "area_name": "RT 013",
                "parent_name": "LUBANG BUAYA",
                "state": 2,
                "last_updated": "2024-09-27T11:02:28.940Z"
            }
        }]));
        let zf = parse_petabencana_floods_at(&zombie, now_secs).expect("zombie ok");
        assert!(zf.available);
        assert_eq!(zf.active_count, 0);
        assert_eq!(zf.max_severity, FloodSeverity::Unknown);
        assert!(zf.zones.is_empty());

        // (b) Missing, malformed, >24h old, and >1h future records dropped; (c) now - 2h kept; (d) +07:00 offset kept
        let mixed = sample_flood_payload(json!([
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "missing", "state": 4 }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "bad", "state": 4, "last_updated": "not-a-timestamp" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "old", "state": 4, "last_updated": "2026-12-29T03:59:59Z" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "too-future", "state": 4, "last_updated": "2026-12-30T05:00:01Z" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "fresh-utc", "state": 2, "last_updated": "2026-12-30T02:00:00.500Z" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "fresh-wib", "state": 3, "last_updated": "2026-12-30T10:30:00+07:00" }
            }
        ]));
        let mf = parse_petabencana_floods_at(&mixed, now_secs).expect("mixed ok");
        assert!(mf.available);
        assert_eq!(mf.active_count, 2);
        assert_eq!(mf.max_severity, FloodSeverity::Moderate);
        let ids: Vec<&str> = mf.zones.iter().map(|z| z.id.as_str()).collect();
        assert_eq!(ids, vec!["fresh-utc", "fresh-wib"]);
    }

    #[tokio::test]
    async fn offline_fallback_returns_honest_unavailable_without_internet() {
        let svc = LiveContextService::with_urls(
            "http://127.0.0.1:1/bmkg".to_string(),
            "http://127.0.0.1:1/pb".to_string(),
        );
        let ctx = svc.get_or_fetch(true).await;
        assert_eq!(ctx.source, LiveContextSource::Offline);
        assert!(ctx.weather.is_none());
        assert!(ctx.floods.is_none());
        assert!(ctx.errors.as_ref().is_some_and(|e| e.len() == 2));
        assert!(ctx.fetched_at.is_some());
    }

    #[test]
    fn iso_parser_round_trips_unix_epoch_and_offsets() {
        assert_eq!(parse_iso_utc_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_utc_secs("1970-01-01T07:00:00+07:00"), Some(0));
        assert_eq!(parse_iso_utc_secs("1970-01-01T07:00:00.940+07:00"), Some(0));
        assert_eq!(parse_iso_utc_secs("2026-02-29T00:00:00Z"), None);
        assert_eq!(parse_iso_utc_secs("2024-09-27T11:02:28.940Z garbage"), None);
        assert!(parse_iso_utc_secs("2024-09-27T11:02:28.940Z").is_some());
    }

    #[test]
    fn nowcast_rss_filters_only_jakarta_items_and_parses_cap_polygons() {
        let rss = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title>Peringatan Dini Cuaca Banten</title>
    <description>Hujan sedang-lebat di Banten.</description>
    <link>https://www.bmkg.go.id/alerts/nowcast/id/CBT20261230001_alert.xml</link>
  </item>
  <item>
    <title><![CDATA[Peringatan Dini Cuaca DKI Jakarta]]></title>
    <description><![CDATA[Potensi hujan lebat disertai kilat di wilayah Jakarta Selatan dan Jakarta Utara.]]></description>
    <link>https://www.bmkg.go.id/alerts/nowcast/id/CDKI20261230002_alert.xml</link>
  </item>
</channel></rss>"#;
        let items = parse_jakarta_nowcast_rss_items(rss);
        assert_eq!(items.len(), 1);
        assert!(items[0].link.contains("CDKI20261230002"));

        let cap = r#"<?xml version="1.0" encoding="UTF-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>CBT20261230001</identifier>
  <info>
    <event>Hujan Lebat</event>
    <severity>Moderate</severity>
    <expires>2026-12-30T15:00:00+07:00</expires>
    <headline>Peringatan Dini Cuaca</headline>
    <description>Berpotensi terjadi hujan sedang-lebat khususnya di PANDEGLANG, SERANG, dan CILEGON dan dapat meluas.</description>
    <area>
      <polygon>-6.25,106.79 -6.25,106.87 -6.18,106.87 -6.18,106.79 -6.25,106.79</polygon>
    </area>
  </info>
</alert>"#;
        let now_secs = parse_iso_utc_secs("2026-12-30T06:00:00Z").expect("now");
        let alert = parse_cap_alert(cap, "fallback", "fallback", now_secs).expect("parse cap");
        assert_eq!(alert.id, "CBT20261230001");
        assert_eq!(alert.severity, WeatherAlertSeverity::Moderate);
        assert_eq!(alert.kecamatan, vec!["PANDEGLANG", "SERANG", "CILEGON"]);
        let ring = &alert.polygons.as_ref().expect("polygons")[0];
        assert_eq!(ring.len(), 5);
        // lat,lon (-6.25,106.79) must swap to GeoJSON [lng, lat]
        assert_eq!(ring[0], [106.79, -6.25]);

        // Expired alert is dropped
        let late_now = parse_iso_utc_secs("2026-12-30T09:00:00Z").expect("late now");
        assert!(parse_cap_alert(cap, "fallback", "fallback", late_now).is_none());
    }

    #[test]
    fn parses_bmkg_region_slots_with_hour_wib() {
        let payload = json!({
            "lokasi": { "kotkab": "Kota Adm. Jakarta Selatan" },
            "data": [{
                "cuaca": [[
                    {
                        "datetime": "2026-12-30T03:00:00Z",
                        "local_datetime": "2026-12-30 10:00:00",
                        "t": 30,
                        "hu": 70,
                        "weather": 3,
                        "weather_desc": "Berawan",
                        "weather_desc_en": "Mostly Cloudy"
                    },
                    {
                        "datetime": "2026-12-30T06:00:00Z",
                        "local_datetime": "2026-12-30 13:00:00",
                        "t": 28,
                        "hu": 84,
                        "weather": 61,
                        "weather_desc": "Hujan Ringan",
                        "weather_desc_en": "Light Rain"
                    }
                ]]
            }]
        });
        let rw = parse_bmkg_region_weather(&payload, JakartaRegionId::Selatan).expect("parse rw");
        assert_eq!(rw.id, JakartaRegionId::Selatan);
        assert_eq!(rw.area_name, "Jakarta Selatan");
        let slots = rw.slots.as_ref().expect("slots");
        assert!(!slots.is_empty());
        assert!(slots
            .iter()
            .any(|s| (s.hour_wib - 13.0).abs() < 0.01 && s.is_raining));

        let mut regions = BTreeMap::new();
        regions.insert(JakartaRegionId::Selatan, rw.clone());
        regions.insert(
            JakartaRegionId::Utara,
            RegionWeather {
                id: JakartaRegionId::Utara,
                area_name: "Jakarta Utara".to_string(),
                lat: -6.1220,
                lng: 106.8000,
                condition: "Clear".to_string(),
                weather_code: Some(0),
                temp_c: Some(30.0),
                humidity_pct: Some(65.0),
                is_raining: false,
                is_heavy_rain: false,
                observed_at: None,
                slots: None,
                kecamatan_id: None,
                kecamatan_name: None,
                kota: Some(JakartaRegionId::Utara),
                adm4: None,
            },
        );
        assert_eq!(
            nearest_jakarta_region_id(-6.2445, 106.7981, Some(&regions)),
            JakartaRegionId::Selatan
        );
        assert_eq!(
            nearest_jakarta_region_id(-6.1352, 106.8133, Some(&regions)),
            JakartaRegionId::Utara
        );
        assert_eq!(
            nearest_jakarta_region_id(-6.1950, 106.8208, None),
            JakartaRegionId::Pusat
        );
    }

    #[test]
    fn bogor_alert_is_rejected_and_dki_kecamatan_allowlist_works() {
        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../data");
        let kec = KecamatanData::load_from_dir(&data_dir).expect("load jakarta_kecamatan.json");
        assert_eq!(kec.entries().len(), 44);
        assert_eq!(kec.mainland_count(), 42);

        // SMAN 49 -> Jagakarsa (93m)
        let sman49 = kec
            .nearest_kecamatan(-6.32474, 106.81981, None)
            .expect("sman49");
        assert_eq!(sman49.id, "jaksel-jagakarsa");
        // GI with preferredKota=pusat -> Menteng; pure haversine -> Setiabudi
        let gi_pure = kec
            .nearest_kecamatan(-6.1950, 106.8208, None)
            .expect("gi pure");
        assert_eq!(gi_pure.id, "jaksel-setiabudi");
        let gi_pref = kec
            .nearest_kecamatan(-6.1950, 106.8208, Some(JakartaRegionId::Pusat))
            .expect("gi pusat");
        assert_eq!(gi_pref.id, "jakpus-menteng");

        // Neighboring Jawa Barat RSS item mentioning "Jakarta" only in description is ignored
        let jabar_rss = r#"<rss><channel><item>
            <title>Peringatan Dini Cuaca Jawa Barat</title>
            <description>Hujan lebat di Bogor dan dapat meluas ke wilayah DKI Jakarta.</description>
            <link>https://www.bmkg.go.id/alerts/nowcast/id/CJB20261230001_alert.xml</link>
        </item></channel></rss>"#;
        assert!(parse_jakarta_nowcast_rss_items(jabar_rss).is_empty());

        // Bogor CAP alert with non-DKI polygon & names -> dropped completely
        let bogor_cap = r#"<alert><identifier>CJB-BOGOR</identifier><info>
            <event>Hujan Lebat dan Petir</event>
            <severity>Moderate</severity>
            <expires>2026-12-30T18:00:00+07:00</expires>
            <description>Berpotensi terjadi hujan lebat khususnya di BABAKAN MADANG, CIGOMBONG, SUKARAJA, SUKARAJA dan dapat meluas ke CIGOMBONG.</description>
            <area><polygon>-6.60,106.82 -6.60,106.92 -6.52,106.92 -6.52,106.82 -6.60,106.82</polygon></area>
        </info></alert>"#;
        let now_secs = parse_iso_utc_secs("2026-12-30T08:00:00Z").expect("now");
        assert!(parse_cap_alert_with_allowlist(bogor_cap, "fb", "fb", now_secs, &kec).is_none());

        // Mixed alert: Bogor names stripped, DKI names kept and deduplicated (incl. alias Palmerah -> PAL MERAH)
        let mixed_cap = r#"<alert><identifier>CDKI-MIX</identifier><info>
            <event>Hujan Lebat</event>
            <severity>Moderate</severity>
            <expires>2026-12-30T18:00:00+07:00</expires>
            <description>Hujan lebat khususnya di BABAKAN MADANG, Jagakarsa, PALMERAH, Jagakarsa, dan dapat meluas ke CIGOMBONG, Tebet.</description>
            <area><polygon>-6.35,106.78 -6.35,106.86 -6.20,106.86 -6.20,106.78 -6.35,106.78</polygon></area>
        </info></alert>"#;
        let alert = parse_cap_alert_with_allowlist(mixed_cap, "fb", "fb", now_secs, &kec)
            .expect("dki alert kept");
        assert_eq!(alert.kecamatan, vec!["JAGAKARSA", "PAL MERAH"]);
        assert_eq!(
            alert.spread_kecamatan.as_deref(),
            Some(&["TEBET".to_string()][..])
        );
        let kotas = alert.affected_kota.unwrap();
        assert!(kotas.contains(&JakartaRegionId::Selatan));
        assert!(kotas.contains(&JakartaRegionId::Barat));
    }

    #[tokio::test]
    async fn kecamatan_cache_reuses_fresh_entry_without_refetch() {
        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../data");
        let kec = Arc::new(KecamatanData::load_from_dir(&data_dir).expect("load kec"));
        let svc = LiveContextService::with_all_urls_and_kecamatan(
            "http://127.0.0.1:1/bmkg".to_string(),
            vec![],
            "http://127.0.0.1:1/pb".to_string(),
            None,
            Arc::clone(&kec),
        );
        let mut seeded = BTreeMap::new();
        seeded.insert(
            "jaksel-jagakarsa".to_string(),
            RegionWeather {
                id: JakartaRegionId::Selatan,
                area_name: "Jagakarsa".to_string(),
                lat: -6.32537,
                lng: 106.81925,
                condition: "Light Rain".to_string(),
                weather_code: Some(61),
                temp_c: Some(26.0),
                humidity_pct: Some(95.0),
                is_raining: true,
                is_heavy_rain: false,
                observed_at: Some("2026-12-30 18:00:00".to_string()),
                slots: None,
                kecamatan_id: Some("jaksel-jagakarsa".to_string()),
                kecamatan_name: Some("Jagakarsa".to_string()),
                kota: Some(JakartaRegionId::Selatan),
                adm4: Some("31.74.09.1001".to_string()),
            },
        );
        svc.set_cached(LiveContext {
            source: LiveContextSource::Backend,
            fetched_at: Some("2026-12-30T11:00:00Z".to_string()),
            weather: None,
            floods: None,
            regions: None,
            kecamatan_weather: Some(seeded),
            alerts: None,
            errors: None,
        })
        .await;

        let got = svc
            .fetch_kecamatan_on_demand(&["jaksel-jagakarsa".to_string()], false)
            .await;
        assert_eq!(got.len(), 1);
        assert_eq!(
            got["jaksel-jagakarsa"].kecamatan_name.as_deref(),
            Some("Jagakarsa")
        );
        let cache_only = svc
            .get_cached_kecamatan_only(&["jaksel-jagakarsa".to_string()])
            .await;
        assert_eq!(cache_only.len(), 1);
    }

    fn spawn_mock_http_server(
        responses: Vec<(&'static str, String)>,
    ) -> (
        String,
        Arc<std::sync::atomic::AtomicUsize>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let addr = listener.local_addr().expect("mock addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let handle = std::thread::spawn(move || {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req_buf = [0u8; 1024];
                let mut total = 0usize;
                while total < req_buf.len() {
                    match stream.read(&mut req_buf[total..]) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            total += n;
                            if req_buf[..total].windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                hits_clone.fetch_add(1, Ordering::SeqCst);
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        (format!("http://{addr}"), hits, handle)
    }

    #[tokio::test]
    async fn force_refresh_cooldown_reuses_cache_and_zero_cooldown_refetches() {
        use std::sync::atomic::Ordering;

        let bmkg_body = json!({
            "lokasi": { "kotkab": "Kota Adm. Jakarta Pusat" },
            "data": [{
                "cuaca": [[{
                    "datetime": "2026-12-29T12:00:00Z",
                    "local_datetime": "2026-12-29 19:00:00",
                    "t": 29,
                    "hu": 75,
                    "weather": 3,
                    "weather_desc": "Berawan",
                    "weather_desc_en": "Mostly Cloudy"
                }]]
            }]
        })
        .to_string();

        let (base_url, hits, server) =
            spawn_mock_http_server(vec![("200 OK", bmkg_body.clone()), ("200 OK", bmkg_body)]);

        let svc = LiveContextService::with_all_urls_and_kecamatan(
            base_url.clone(),
            vec![(JakartaRegionId::Pusat, format!("{base_url}/bmkg"))],
            "http://127.0.0.1:1/pb".to_string(),
            None,
            Arc::new(KecamatanData::empty()),
        );

        let first = svc.get_or_fetch(true).await;
        assert_eq!(first.source, LiveContextSource::Backend);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Rapid forced refresh within 60s cooldown must reuse cache without hitting upstream.
        let second = svc.get_or_fetch(true).await;
        assert_eq!(second.fetched_at, first.fetched_at);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // With cooldown overridden to zero in tests, forced refresh hits upstream again.
        let svc_no_cd = svc.with_force_refresh_cooldown(Duration::ZERO);
        let third = svc_no_cd.get_or_fetch(true).await;
        assert_eq!(third.source, LiveContextSource::Backend);
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        let _ = server.join();
    }

    #[tokio::test]
    async fn read_body_limited_rejects_oversized_response_and_allows_small_response() {
        let small = r#"{"ok":true}"#.to_string();
        let big = "x".repeat(256);
        let (base_url, _hits, server) =
            spawn_mock_http_server(vec![("200 OK", small), ("200 OK", big)]);

        let client = reqwest::Client::new();
        let ok_resp = client
            .get(format!("{base_url}/small"))
            .send()
            .await
            .unwrap();
        let ok_bytes = read_body_limited(ok_resp, 64).await.expect("small ok");
        assert_eq!(ok_bytes, br#"{"ok":true}"#);

        let big_resp = client.get(format!("{base_url}/big")).send().await.unwrap();
        let err = read_body_limited(big_resp, 64)
            .await
            .expect_err("big rejected");
        assert_eq!(err, "response too large");

        let _ = server.join();
    }

    #[test]
    fn upstream_redirect_allowlist_enforces_https_and_approved_hosts() {
        assert!(is_allowed_upstream_url(
            &reqwest::Url::parse("https://api.bmkg.go.id/publik/prakiraan-cuaca").unwrap()
        ));
        assert!(is_allowed_upstream_url(
            &reqwest::Url::parse("https://www.bmkg.go.id/alerts/nowcast/id/foo.xml").unwrap()
        ));
        assert!(is_allowed_upstream_url(
            &reqwest::Url::parse("https://data.petabencana.id/floods?admin=ID-JK").unwrap()
        ));
        assert!(!is_allowed_upstream_url(
            &reqwest::Url::parse("http://api.bmkg.go.id/publik/prakiraan-cuaca").unwrap()
        ));
        assert!(!is_allowed_upstream_url(
            &reqwest::Url::parse("https://evil.example.com/steal").unwrap()
        ));
        assert!(!is_allowed_upstream_url(
            &reqwest::Url::parse("https://sub.api.bmkg.go.id/other").unwrap()
        ));
    }
}
