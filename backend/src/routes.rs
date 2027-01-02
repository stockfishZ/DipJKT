use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

use crate::data::KecamatanData;
use crate::db::{ReportStore, WeatherVoteUpsertInput};
use crate::error::AppError;
use crate::live_context::MAX_KECAMATAN_PER_REQUEST;
use crate::models::{
    HealthResponse, KecamatanWeatherConsensus, LiveContext, PlaceSearchResponse,
    ReportCountResponse, ReportCreateRequest, ReportCreateResponse, ReportsListResponse,
    RouteRequest, WeatherOverride, WeatherOverrideSource, WeatherVoteRequest, WeatherVoteResponse,
    ENGINE_ID, MAX_WEATHER_OVERRIDES_PER_REQUEST, WEATHER_VOTE_TTL_MS,
};
use crate::router::{self, iso_utc_from_unix_ms, now_unix_ms, parse_iso_utc_ms};
use crate::AppState;

const DEFAULT_PLACE_SEARCH_LIMIT: usize = 10;
const MAX_PLACE_SEARCH_LIMIT: usize = 20;
const DEFAULT_REPORT_LIST_LIMIT: usize = 20;
const MAX_REPORT_LIST_LIMIT: usize = 100;
const MAX_REPORT_NOTE_CHARS: usize = 1000;
const MAX_ROUTE_ID_CHARS: usize = 128;
const MAX_ROUTE_SUMMARY_CHARS: usize = 256;
const MIN_VOTER_TOKEN_LEN: usize = 16;
const MAX_VOTER_TOKEN_LEN: usize = 64;
const MAX_PREDICTED_CONDITION_CHARS: usize = 80;

pub const WEATHER_VOTE_RATE_WINDOW_MS: i64 = 10 * 60 * 1000;
pub const WEATHER_VOTE_MAX_PER_VOTER: usize = 6;
pub const WEATHER_VOTE_MAX_DISTRICTS_PER_VOTER: usize = 3;
pub const WEATHER_VOTE_MAX_PER_IP: usize = 20;
pub const COMMUNITY_WEATHER_CACHE_TTL_MS: i64 = 45_000;
const MAX_RATE_LIMIT_BUCKETS: usize = 256;

#[derive(Debug, Default)]
struct VoteRateLimitState {
    by_voter: std::collections::HashMap<String, VecDeque<(i64, String)>>,
    by_ip: std::collections::HashMap<String, VecDeque<i64>>,
}

#[derive(Debug, Clone)]
struct CommunityWeatherSnapshot {
    fetched_at_ms: i64,
    by_kecamatan: BTreeMap<String, KecamatanWeatherConsensus>,
}

/// Shared runtime state for anonymous weather vote hashing, rate limiting, and the
/// 45s in-memory community consensus snapshot (kept strictly outside BMKG's 15m cache).
#[derive(Clone)]
pub struct WeatherVoteRuntime {
    salt: Arc<str>,
    rate_limits: Arc<Mutex<VoteRateLimitState>>,
    snapshot: Arc<RwLock<Option<CommunityWeatherSnapshot>>>,
}

impl WeatherVoteRuntime {
    pub fn new(salt: impl Into<String>) -> Self {
        Self {
            salt: Arc::from(salt.into()),
            rate_limits: Arc::new(Mutex::new(VoteRateLimitState::default())),
            snapshot: Arc::new(RwLock::new(None)),
        }
    }

    pub fn from_env() -> Self {
        let salt = std::env::var("WEATHER_VOTE_SALT")
            .ok()
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        Self::new(salt)
    }

    pub fn hash_voter_token(&self, token: &str) -> String {
        sha256_hex_parts(&["dipjkt-voter:", self.salt.as_ref(), ":", token])
    }

    pub fn hash_client_ip(&self, ip: &str) -> String {
        sha256_hex_parts(&["dipjkt-ip:", self.salt.as_ref(), ":", ip])
    }

    pub fn extract_ip_hash(&self, headers: &HeaderMap) -> Option<String> {
        let raw_ip = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                headers
                    .get("x-real-ip")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })?;
        Some(self.hash_client_ip(raw_ip))
    }

    /// Enforce in-memory per-voter (`<= 6 / 10m`, `<= 3 distinct kecamatan / 10m`) and
    /// per-hashed-IP (`<= 20 / 10m`) rate limits. `withdraw: true` skips voter quotas so
    /// Undo always works smoothly while still guarding IP writes.
    pub fn check_and_record_rate_limit(
        &self,
        voter_hash: &str,
        ip_hash: Option<&str>,
        kecamatan_id: &str,
        is_withdraw: bool,
        now_ms: i64,
    ) -> Result<(), AppError> {
        let cutoff = now_ms.saturating_sub(WEATHER_VOTE_RATE_WINDOW_MS);
        let mut guard = self
            .rate_limits
            .lock()
            .map_err(|_| AppError::internal("weather_votes.rate_limit", "mutex poisoned"))?;

        if guard.by_voter.len() > MAX_RATE_LIMIT_BUCKETS {
            guard.by_voter.retain(|_, q| {
                while q.front().is_some_and(|(ts, _)| *ts <= cutoff) {
                    q.pop_front();
                }
                !q.is_empty()
            });
        }
        if guard.by_ip.len() > MAX_RATE_LIMIT_BUCKETS {
            guard.by_ip.retain(|_, q| {
                while q.front().is_some_and(|ts| *ts <= cutoff) {
                    q.pop_front();
                }
                !q.is_empty()
            });
        }

        if let Some(ip_key) = ip_hash {
            let ip_q = guard.by_ip.entry(ip_key.to_string()).or_default();
            while ip_q.front().is_some_and(|ts| *ts <= cutoff) {
                ip_q.pop_front();
            }
            if ip_q.len() >= WEATHER_VOTE_MAX_PER_IP {
                return Err(AppError::too_many_requests(
                    "rateLimitExceeded",
                    "Too many weather requests from this network — try again shortly",
                ));
            }
        }

        if !is_withdraw {
            let voter_q = guard.by_voter.entry(voter_hash.to_string()).or_default();
            while voter_q.front().is_some_and(|(ts, _)| *ts <= cutoff) {
                voter_q.pop_front();
            }
            if voter_q.len() >= WEATHER_VOTE_MAX_PER_VOTER {
                return Err(AppError::too_many_requests(
                    "rateLimitExceeded",
                    "Too many weather votes — try again in a few minutes",
                ));
            }
            let distinct_kecs: HashSet<&str> = voter_q.iter().map(|(_, k)| k.as_str()).collect();
            if !distinct_kecs.contains(kecamatan_id)
                && distinct_kecs.len() >= WEATHER_VOTE_MAX_DISTRICTS_PER_VOTER
            {
                return Err(AppError::too_many_requests(
                    "tooManyDistricts",
                    "You can report weather for up to 3 districts per 10 minutes",
                ));
            }
            voter_q.push_back((now_ms, kecamatan_id.to_string()));
        }

        if let Some(ip_key) = ip_hash {
            guard
                .by_ip
                .entry(ip_key.to_string())
                .or_default()
                .push_back(now_ms);
        }

        Ok(())
    }

    pub async fn invalidate(&self) {
        let mut guard = self.snapshot.write().await;
        *guard = None;
    }

    pub async fn get_community_weather(
        &self,
        store: &ReportStore,
        kecamatan: &KecamatanData,
        now_ms: i64,
    ) -> BTreeMap<String, KecamatanWeatherConsensus> {
        {
            let guard = self.snapshot.read().await;
            if let Some(snap) = guard.as_ref() {
                let age = now_ms.saturating_sub(snap.fetched_at_ms);
                let any_expired = snap.by_kecamatan.values().any(|c| {
                    c.expires_at
                        .as_deref()
                        .and_then(parse_iso_utc_ms)
                        .is_some_and(|exp| exp <= now_ms)
                });
                if (0..COMMUNITY_WEATHER_CACHE_TTL_MS).contains(&age) && !any_expired {
                    return snap.by_kecamatan.clone();
                }
            }
        }

        match store.list_active_weather_consensus(kecamatan, now_ms).await {
            Ok(fresh) => {
                let mut guard = self.snapshot.write().await;
                *guard = Some(CommunityWeatherSnapshot {
                    fetched_at_ms: now_ms,
                    by_kecamatan: fresh.clone(),
                });
                fresh
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to load community weather consensus");
                BTreeMap::new()
            }
        }
    }

    pub async fn get_community_quorum_overrides(
        &self,
        store: &ReportStore,
        kecamatan: &KecamatanData,
        ids: &[String],
        now_ms: i64,
    ) -> BTreeMap<String, WeatherOverride> {
        if ids.is_empty() {
            return BTreeMap::new();
        }
        let consensus_map = self.get_community_weather(store, kecamatan, now_ms).await;
        let mut out = BTreeMap::new();
        for id in ids {
            let Some(entry) = consensus_map.get(id) else {
                continue;
            };
            if !entry.quorum_met || !entry.override_applied {
                continue;
            }
            let (Some(condition), Some(expires_at)) =
                (entry.leading_condition, entry.expires_at.as_ref())
            else {
                continue;
            };
            let Some(exp_ms) = parse_iso_utc_ms(expires_at) else {
                continue;
            };
            if exp_ms <= now_ms {
                continue;
            }
            out.insert(
                id.clone(),
                WeatherOverride {
                    kecamatan_id: id.clone(),
                    condition,
                    source: WeatherOverrideSource::CommunityQuorum,
                    voted_at: iso_utc_from_unix_ms(exp_ms.saturating_sub(WEATHER_VOTE_TTL_MS)),
                    expires_at: expires_at.clone(),
                },
            );
        }
        out
    }

    /// Returns `true` when the in-memory community consensus snapshot is currently populated.
    pub fn snapshot_is_cached(&self) -> bool {
        self.snapshot.try_read().is_ok_and(|guard| guard.is_some())
    }
}

fn sha256_hex_parts(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part.as_bytes());
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[derive(Debug, Deserialize)]
pub struct PlaceSearchQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct ReportsListQuery {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextQuery {
    #[serde(default)]
    pub refresh: Option<bool>,
    #[serde(default)]
    pub orig_lat: Option<f64>,
    #[serde(default)]
    pub orig_lng: Option<f64>,
    #[serde(default)]
    pub dest_lat: Option<f64>,
    #[serde(default)]
    pub dest_lng: Option<f64>,
    #[serde(default)]
    pub kecamatan: Option<String>,
}

pub async fn health(State(state): State<AppState>) -> Result<Json<HealthResponse>, AppError> {
    let report_count = state
        .reports
        .count_reports()
        .await
        .map_err(|err| AppError::internal("health.count_reports", err))?;

    Ok(Json(HealthResponse {
        status: "ok".to_string(),
        engine: ENGINE_ID.to_string(),
        version: state.version.clone(),
        stop_count: state.network.stops().len(),
        line_count: state.network.lines().len(),
        place_count: state.places.places().len(),
        report_count,
        jakarta_hour: router::current_jakarta_hour(),
        places_count: state.geocoder.places_count(),
        places_source: Some(state.geocoder.source_id().to_string()),
    }))
}

pub async fn get_network(State(state): State<AppState>) -> impl IntoResponse {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );
    (StatusCode::OK, headers, state.network_json.clone())
}

pub async fn get_places(State(state): State<AppState>) -> impl IntoResponse {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );
    (StatusCode::OK, headers, state.places_json.clone())
}

pub async fn search_places(
    State(state): State<AppState>,
    query: Result<Query<PlaceSearchQuery>, QueryRejection>,
) -> Result<Json<PlaceSearchResponse>, AppError> {
    let Query(params) =
        query.map_err(|_| AppError::bad_request("invalidQuery", "Invalid search parameters"))?;
    let limit = params
        .limit
        .unwrap_or(DEFAULT_PLACE_SEARCH_LIMIT)
        .clamp(1, MAX_PLACE_SEARCH_LIMIT);
    let geocoder = Arc::clone(&state.geocoder);
    let q = params.q.clone();
    let results = tokio::task::spawn_blocking(move || geocoder.search(&q, limit))
        .await
        .map_err(|err| AppError::internal("search_places.join", err))?;

    Ok(Json(PlaceSearchResponse {
        query: params.q,
        results,
        source: state.geocoder.source_id().to_string(),
        unsolved_notice: state.geocoder.is_unsolved_starter(),
        total_count: state.geocoder.places_count(),
    }))
}

fn collect_route_kecamatan_ids(
    kecamatan: &KecamatanData,
    orig: Option<(f64, f64)>,
    dest: Option<(f64, f64)>,
    explicit_csv: Option<&str>,
    sample_fractions: &[f64],
) -> Vec<String> {
    if kecamatan.is_empty() {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    let mut push_id = |id: String| {
        if ids.len() < MAX_KECAMATAN_PER_REQUEST && seen.insert(id.clone()) {
            ids.push(id);
        }
    };

    if let Some(csv) = explicit_csv {
        for raw in csv.split(',') {
            let trimmed = raw.trim();
            if let Some(entry) = kecamatan.get_mainland(trimmed) {
                push_id(entry.id.clone());
            }
        }
    }

    let valid_orig = orig.filter(|(lat, lng)| lat.is_finite() && lng.is_finite());
    let valid_dest = dest.filter(|(lat, lng)| lat.is_finite() && lng.is_finite());

    if let Some((olat, olng)) = valid_orig {
        if let Some(entry) = kecamatan.nearest_kecamatan(olat, olng, None) {
            push_id(entry.id.clone());
        }
    }
    if let (Some((olat, olng)), Some((dlat, dlng))) = (valid_orig, valid_dest) {
        for &t in sample_fractions {
            let mlat = olat + (dlat - olat) * t;
            let mlng = olng + (dlng - olng) * t;
            if let Some(entry) = kecamatan.nearest_kecamatan(mlat, mlng, None) {
                push_id(entry.id.clone());
            }
        }
    }
    if let Some((dlat, dlng)) = valid_dest {
        if let Some(entry) = kecamatan.nearest_kecamatan(dlat, dlng, None) {
            push_id(entry.id.clone());
        }
    }

    ids
}

pub async fn get_context(
    State(state): State<AppState>,
    query: Result<Query<ContextQuery>, QueryRejection>,
) -> Result<Json<LiveContext>, AppError> {
    let (force, kecamatan_ids) = match query {
        Ok(Query(params)) => {
            let orig = params.orig_lat.zip(params.orig_lng);
            let dest = params.dest_lat.zip(params.dest_lng);
            let ids = collect_route_kecamatan_ids(
                &state.kecamatan,
                orig,
                dest,
                params.kecamatan.as_deref(),
                &[0.5],
            );
            (params.refresh.unwrap_or(false), ids)
        }
        Err(_) => (false, Vec::new()),
    };
    let mut context = state
        .live_context
        .get_or_fetch_with_kecamatan(force, &kecamatan_ids)
        .await;
    // Populate community consensus strictly OUTSIDE the 15-minute BMKG cache,
    // behind the 45s in-memory snapshot invalidated on every POST /api/weather-votes.
    let community = state
        .weather_votes
        .get_community_weather(&state.reports, &state.kecamatan, now_unix_ms())
        .await;
    context.community_weather = (!community.is_empty()).then_some(community);
    Ok(Json(context))
}

pub async fn post_weather_vote(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Result<impl IntoResponse, AppError> {
    let bytes = read_body_bytes(body)?;
    let req: WeatherVoteRequest = serde_json::from_slice(&bytes).map_err(|err| {
        AppError::bad_request(
            "invalidWeatherVote",
            format!("Invalid weather vote payload: {}", concise_serde_msg(&err)),
        )
    })?;

    let token = req.voter_token.trim();
    if token.len() < MIN_VOTER_TOKEN_LEN
        || token.len() > MAX_VOTER_TOKEN_LEN
        || !token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::bad_request(
            "invalidVoterToken",
            "voterToken must be 16-64 URL-safe ASCII characters",
        ));
    }

    let raw_kec = req.kecamatan_id.trim();
    if raw_kec.is_empty() {
        return Err(AppError::bad_request(
            "invalidKecamatanId",
            "kecamatanId is required",
        ));
    }
    let Some(kec_entry) = state.kecamatan.get_mainland(raw_kec) else {
        return Err(AppError::unprocessable(
            "outOfJakarta",
            "kecamatanId is outside mainland DKI Jakarta coverage",
        ));
    };

    let reported_condition = if req.withdraw {
        None
    } else {
        Some(req.reported_condition.ok_or_else(|| {
            AppError::bad_request(
                "missingReportedCondition",
                "reportedCondition is required when withdraw is false",
            )
        })?)
    };

    let predicted_condition = normalize_optional_field(
        req.predicted_condition,
        MAX_PREDICTED_CONDITION_CHARS,
        "predictedConditionTooLong",
        "predictedCondition",
    )?;

    let voter_hash = state.weather_votes.hash_voter_token(token);
    let ip_hash = state.weather_votes.extract_ip_hash(&headers);
    let now_ms = now_unix_ms();

    state.weather_votes.check_and_record_rate_limit(
        &voter_hash,
        ip_hash.as_deref(),
        &kec_entry.id,
        req.withdraw,
        now_ms,
    )?;

    let response = if req.withdraw {
        let consensus = state
            .reports
            .withdraw_weather_vote(&kec_entry.id, &kec_entry.name, &voter_hash, now_ms)
            .await
            .map_err(|err| AppError::internal("post_weather_vote.withdraw", err))?;
        WeatherVoteResponse {
            saved: false,
            kecamatan_id: kec_entry.id.clone(),
            kecamatan_name: kec_entry.name.clone(),
            accurate: None,
            reported_condition: None,
            expires_at: None,
            consensus,
        }
    } else {
        let cond = reported_condition.expect("validated above");
        let (expires_at, consensus) = state
            .reports
            .upsert_weather_vote(WeatherVoteUpsertInput {
                kecamatan_id: kec_entry.id.clone(),
                kecamatan_name: kec_entry.name.clone(),
                voter_hash,
                accurate: req.accurate,
                reported_condition: cond,
                predicted_condition,
                now_ms,
            })
            .await
            .map_err(|err| AppError::internal("post_weather_vote.upsert", err))?;
        WeatherVoteResponse {
            saved: true,
            kecamatan_id: kec_entry.id.clone(),
            kecamatan_name: kec_entry.name.clone(),
            accurate: Some(req.accurate),
            reported_condition: Some(cond),
            expires_at: Some(expires_at),
            consensus,
        }
    };

    // Immediately invalidate the 45s community snapshot cache on every vote or withdraw.
    state.weather_votes.invalidate().await;

    Ok((StatusCode::OK, Json(response)))
}

pub async fn post_route(
    State(state): State<AppState>,
    body: Result<Bytes, BytesRejection>,
) -> Result<impl IntoResponse, AppError> {
    let bytes = read_body_bytes(body)?;
    let req: RouteRequest = serde_json::from_slice(&bytes).map_err(|err| {
        AppError::bad_request(
            "invalidRouteRequest",
            format!("Malformed route request JSON: {}", concise_serde_msg(&err)),
        )
    })?;

    // Non-blocking enrichment from already-cached live context only (never waits on external APIs).
    let now_ms = now_unix_ms();
    let mut effective_req = req.clone();
    let use_live = effective_req.use_live_context.unwrap_or(true);
    let has_custom_departure_hour = effective_req.departure_hour.is_some_and(f64::is_finite);

    // Validate caller `weatherOverrides`: max 5 entries, mainland DKI IDs, drop expired entries.
    let mut sanitized_overrides: BTreeMap<String, WeatherOverride> = BTreeMap::new();
    if let Some(caller_overrides) = effective_req.weather_overrides.take() {
        if caller_overrides.len() > MAX_WEATHER_OVERRIDES_PER_REQUEST {
            return Err(AppError::bad_request(
                "tooManyWeatherOverrides",
                format!(
                    "weatherOverrides supports at most {MAX_WEATHER_OVERRIDES_PER_REQUEST} entries"
                ),
            ));
        }
        for (key, ov) in caller_overrides {
            if key != ov.kecamatan_id {
                return Err(AppError::bad_request(
                    "invalidWeatherOverride",
                    "weatherOverrides key must match entry kecamatanId",
                ));
            }
            if !state.kecamatan.is_empty() && state.kecamatan.get_mainland(&key).is_none() {
                return Err(AppError::unprocessable(
                    "outOfJakarta",
                    "weatherOverrides kecamatanId is outside mainland DKI Jakarta coverage",
                ));
            }
            let Some(exp_ms) = parse_iso_utc_ms(&ov.expires_at) else {
                continue;
            };
            if exp_ms <= now_ms {
                continue;
            }
            sanitized_overrides.insert(key, ov);
        }
    }

    let route_kec_ids = if !state.kecamatan.is_empty() {
        collect_route_kecamatan_ids(
            &state.kecamatan,
            Some((req.origin.coord[1], req.origin.coord[0])),
            Some((req.destination.coord[1], req.destination.coord[0])),
            None,
            &[0.25, 0.5, 0.75],
        )
    } else {
        Vec::new()
    };

    // Flood zones remain decoupled from `use_live_context === false` ("Include rain delays").
    if effective_req.flood_zones.is_none() {
        if let Some(cached) = state.live_context.get_cached_only().await {
            if let Some(floods) = cached.floods.as_ref().filter(|f| f.available) {
                effective_req.flood_zones = Some(floods.zones.clone());
            }
        }
    }

    if use_live {
        if effective_req.live_rain.is_none()
            || effective_req.live_heavy_rain.is_none()
            || effective_req.regions.is_none()
            || effective_req.alerts.is_none()
        {
            if let Some(cached) = state.live_context.get_cached_only().await {
                if effective_req.live_rain.is_none() && effective_req.live_heavy_rain.is_none() {
                    if let Some(weather) = cached.weather.as_ref().filter(|w| w.available) {
                        effective_req.live_rain = Some(weather.is_raining);
                        effective_req.live_heavy_rain = Some(weather.is_heavy_rain);
                    }
                }
                if effective_req.regions.is_none() {
                    if let Some(regions) = cached.regions.as_ref().filter(|m| !m.is_empty()) {
                        effective_req.regions = Some(regions.clone());
                    }
                }
                if effective_req.alerts.is_none() {
                    if let Some(alerts) = cached.alerts.as_ref().filter(|a| !a.is_empty()) {
                        effective_req.alerts = Some(alerts.clone());
                    }
                }
            }
        }
        if effective_req.kecamatan_weather.is_none() && !route_kec_ids.is_empty() {
            let cached_kec = state
                .live_context
                .get_cached_kecamatan_only(&route_kec_ids)
                .await;
            if !cached_kec.is_empty() {
                effective_req.kecamatan_weather = Some(cached_kec);
            }
        }
        // Auto-inject cached DB `community_quorum` entries on live-hour trips when caller didn't supply that district.
        if !has_custom_departure_hour && !route_kec_ids.is_empty() {
            let quorum_overrides = state
                .weather_votes
                .get_community_quorum_overrides(
                    &state.reports,
                    &state.kecamatan,
                    &route_kec_ids,
                    now_ms,
                )
                .await;
            for (kec_id, ov) in quorum_overrides {
                sanitized_overrides.entry(kec_id).or_insert(ov);
            }
        }
    }

    if !sanitized_overrides.is_empty() {
        effective_req.weather_overrides = Some(sanitized_overrides);
    }

    let mut response = router::route_trip_with_dipml_and_kecamatan(
        &state.network,
        &state.routing_graph,
        &state.dipml,
        &state.kecamatan,
        &effective_req,
    )?;
    // Echo the caller's original request so unrequested flood polygons don't bloat the payload.
    response.request = req;
    Ok((StatusCode::OK, Json(response)))
}

pub async fn post_report(
    State(state): State<AppState>,
    body: Result<Bytes, BytesRejection>,
) -> Result<impl IntoResponse, AppError> {
    let bytes = read_body_bytes(body)?;
    let mut req: ReportCreateRequest = serde_json::from_slice(&bytes).map_err(|err| {
        AppError::bad_request(
            "invalidReportRequest",
            format!("Invalid report payload: {}", concise_serde_msg(&err)),
        )
    })?;

    req.note = req.note.trim().to_string();
    if req.note.chars().count() > MAX_REPORT_NOTE_CHARS {
        return Err(AppError::bad_request(
            "noteTooLong",
            format!("Note must be {MAX_REPORT_NOTE_CHARS} characters or fewer"),
        ));
    }

    req.route_id = normalize_optional_field(
        req.route_id,
        MAX_ROUTE_ID_CHARS,
        "routeIdTooLong",
        "routeId",
    )?;
    req.route_summary = normalize_optional_field(
        req.route_summary,
        MAX_ROUTE_SUMMARY_CHARS,
        "routeSummaryTooLong",
        "routeSummary",
    )?;

    let (report, total_count) = state
        .reports
        .insert_report(req)
        .await
        .map_err(|err| AppError::internal("post_report.insert_report", err))?;

    Ok((
        StatusCode::CREATED,
        Json(ReportCreateResponse {
            report,
            total_count,
        }),
    ))
}

pub async fn get_reports_count(
    State(state): State<AppState>,
) -> Result<Json<ReportCountResponse>, AppError> {
    let total_count = state
        .reports
        .count_reports()
        .await
        .map_err(|err| AppError::internal("get_reports_count", err))?;

    Ok(Json(ReportCountResponse { total_count }))
}

pub async fn list_reports(
    State(state): State<AppState>,
    query: Result<Query<ReportsListQuery>, QueryRejection>,
) -> Result<Json<ReportsListResponse>, AppError> {
    let Query(params) =
        query.map_err(|_| AppError::bad_request("invalidQuery", "Invalid limit parameter"))?;
    let limit = params
        .limit
        .unwrap_or(DEFAULT_REPORT_LIST_LIMIT)
        .clamp(1, MAX_REPORT_LIST_LIMIT);

    let (reports, total_count) = state
        .reports
        .list_reports_with_count(limit)
        .await
        .map_err(|err| AppError::internal("list_reports", err))?;

    Ok(Json(ReportsListResponse {
        reports,
        total_count,
    }))
}

pub async fn api_not_found() -> AppError {
    AppError::not_found("notFound", "API endpoint not found")
}

fn read_body_bytes(body: Result<Bytes, BytesRejection>) -> Result<Bytes, AppError> {
    match body {
        Ok(bytes) => Ok(bytes),
        Err(rej) if rej.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            Err(AppError::payload_too_large())
        }
        Err(_) => Err(AppError::bad_request(
            "invalidBody",
            "Could not read request body",
        )),
    }
}

fn normalize_optional_field(
    raw: Option<String>,
    max_chars: usize,
    code: &'static str,
    field: &'static str,
) -> Result<Option<String>, AppError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_chars {
        return Err(AppError::bad_request(
            code,
            format!("{field} must be {max_chars} characters or fewer"),
        ));
    }
    Ok(Some(trimmed.to_string()))
}

fn concise_serde_msg(err: &serde_json::Error) -> String {
    let raw = err.to_string();
    let trimmed = raw.lines().next().unwrap_or("invalid JSON");
    trimmed.chars().take(180).collect()
}
