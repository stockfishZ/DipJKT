use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::sync::RwLock;

use crate::geo::haversine_meters;
use crate::models::{
    Coord, FloodSeverity, FloodZone, JakartaRegionId, LiveContext, LiveContextSource, LiveFloods,
    LiveWeather, RegionForecastSlot, RegionWeather, WeatherAlert, WeatherAlertSeverity,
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
pub const MAX_FLOOD_AGE_SECS: u64 = 24 * 60 * 60;
pub const MAX_FLOOD_FUTURE_SKEW_SECS: i64 = 60 * 60;
pub const SLOT_MATCH_MAX_HOURS: f64 = 1.5;
const MAX_FORECAST_SLOTS: usize = 6;
const MAX_NOWCAST_CAP_FETCHES: usize = 2;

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

#[derive(Clone)]
pub struct LiveContextService {
    client: reqwest::Client,
    region_urls: Vec<(JakartaRegionId, String)>,
    petabencana_url: String,
    nowcast_rss_url: Option<String>,
    cache: Arc<RwLock<Option<CacheEntry>>>,
}

impl LiveContextService {
    pub fn new() -> Self {
        let region_urls = JakartaRegionId::ALL
            .into_iter()
            .map(|id| (id, format!("{BMKG_BASE_URL}?adm4={}", id.adm4())))
            .collect();
        Self::with_all_urls(
            region_urls,
            PETABENCANA_FLOODS_URL.to_string(),
            Some(BMKG_NOWCAST_RSS_URL.to_string()),
        )
    }

    pub fn with_urls(bmkg_url: String, petabencana_url: String) -> Self {
        Self::with_all_urls(
            vec![(JakartaRegionId::Pusat, bmkg_url)],
            petabencana_url,
            None,
        )
    }

    pub fn with_all_urls(
        region_urls: Vec<(JakartaRegionId, String)>,
        petabencana_url: String,
        nowcast_rss_url: Option<String>,
    ) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(LIVE_TIMEOUT_SECS))
            .user_agent(LIVE_USER_AGENT)
            .build()
            .unwrap_or_else(|err| {
                tracing::warn!(error = %err, "failed to build custom reqwest client; using default");
                reqwest::Client::new()
            });
        Self {
            client,
            region_urls,
            petabencana_url,
            nowcast_rss_url,
            cache: Arc::new(RwLock::new(None)),
        }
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

    /// Seed the in-memory cache (used by tests to verify cache-only routing enrichment).
    pub async fn set_cached(&self, context: LiveContext) {
        let mut guard = self.cache.write().await;
        *guard = Some(CacheEntry {
            stored_at: Instant::now(),
            context,
        });
    }

    /// Return fresh cached live context or fetch 5 BMKG regions + PetaBencana + Nowcast RSS/CAP concurrently (6s timeout).
    /// Never panics and never fabricates rain, floods, or storm alerts when offline.
    pub async fn get_or_fetch(&self, force: bool) -> LiveContext {
        if !force {
            let guard = self.cache.read().await;
            if let Some(entry) = guard.as_ref() {
                if is_entry_fresh(entry) {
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
        let body: serde_json::Value = resp.json().await.map_err(|_| "invalid JSON".to_string())?;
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
        let rss_xml = resp.text().await.map_err(|_| "invalid XML".to_string())?;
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
            cap_handles.push(tokio::spawn(async move {
                let resp = client.get(&item.link).send().await.ok()?;
                if !resp.status().is_success() {
                    return None;
                }
                let cap_xml = resp.text().await.ok()?;
                parse_cap_alert(
                    &cap_xml,
                    &format!("bmkg-nowcast-{idx}"),
                    &item.title,
                    now_secs,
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

async fn fetch_bmkg_region(
    client: &reqwest::Client,
    id: JakartaRegionId,
    url: &str,
) -> Result<RegionWeather, String> {
    let resp = client.get(url).send().await.map_err(concise_reqwest_err)?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let body: serde_json::Value = resp.json().await.map_err(|_| "invalid JSON".to_string())?;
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

fn is_entry_fresh(entry: &CacheEntry) -> bool {
    let ttl = if entry.context.source == LiveContextSource::Offline {
        Duration::from_secs(OFFLINE_CACHE_TTL_SECS)
    } else {
        Duration::from_secs(LIVE_CACHE_TTL_SECS)
    };
    entry.stored_at.elapsed() < ttl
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

pub fn parse_jakarta_nowcast_rss_items(rss_xml: &str) -> Vec<NowcastRssItem> {
    let mut matched = Vec::new();
    for item_xml in extract_all_xml_tags(rss_xml, "item") {
        let title = extract_xml_tag(&item_xml, "title").unwrap_or_default();
        let description = extract_xml_tag(&item_xml, "description").unwrap_or_default();
        let link = extract_xml_tag(&item_xml, "link").unwrap_or_default();
        let combined = format!("{title} {description}").to_ascii_lowercase();
        if combined.contains("jakarta") && !link.is_empty() {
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

/// Extract kecamatan names appearing after `"khususnya di "` in BMKG CAP description text.
pub fn extract_kecamatan_from_description(description: &str) -> Vec<String> {
    let lower = description.to_ascii_lowercase();
    let needle = "khususnya di ";
    let Some(pos) = lower.find(needle) else {
        return Vec::new();
    };
    let tail = &description[pos + needle.len()..];
    let tail_lower = tail.to_ascii_lowercase();
    let mut end = tail.len();
    for stopper in [
        " dan dapat",
        " kondisi ini",
        " berlaku",
        ". ",
        ".\n",
        ".\r",
        "(",
    ] {
        if let Some(s_pos) = tail_lower.find(stopper) {
            end = end.min(s_pos);
        }
    }
    let slice = tail[..end].trim().trim_end_matches('.');
    let mut out = Vec::new();
    for chunk in slice.split([',', ';', ':']) {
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
            // Keep short uppercase-ish kecamatan names (e.g. "KEMAYORAN", "TEBET", "SERANG").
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

pub fn parse_cap_alert(
    cap_xml: &str,
    fallback_id: &str,
    fallback_title: &str,
    now_secs: i64,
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
    let kecamatan = extract_kecamatan_from_description(&description);

    let polygons: Vec<Vec<Coord>> = extract_all_xml_tags(cap_xml, "polygon")
        .into_iter()
        .filter_map(|p| parse_cap_polygon(&p))
        .collect();

    Some(WeatherAlert {
        id,
        title,
        severity,
        event,
        kecamatan,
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
}
