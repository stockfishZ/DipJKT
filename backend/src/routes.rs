use std::collections::hash_map::RandomState;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::hash::{BuildHasher, Hasher};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::data::KecamatanData;
use crate::error::AppError;
use crate::live_context::MAX_KECAMATAN_PER_REQUEST;
use crate::models::{
    HealthResponse, LiveContext, PlaceSearchResponse, ReportCountResponse, ReportCreateRequest,
    ReportCreateResponse, ReportsListResponse, RouteRequest, WeatherOverride, ENGINE_ID,
    MAX_WEATHER_OVERRIDES_PER_REQUEST,
};
use crate::router::{self, now_unix_ms, parse_iso_utc_ms};
use crate::AppState;

const DEFAULT_PLACE_SEARCH_LIMIT: usize = 10;
const MAX_PLACE_SEARCH_LIMIT: usize = 20;
const DEFAULT_REPORT_LIST_LIMIT: usize = 20;
const MAX_REPORT_LIST_LIMIT: usize = 100;
const MIN_REPORT_NOTE_CHARS: usize = 5;
const MAX_REPORT_NOTE_CHARS: usize = 1000;
const MAX_ROUTE_ID_CHARS: usize = 128;
const MAX_ROUTE_SUMMARY_CHARS: usize = 256;

pub const RATE_LIMIT_WINDOW_MS: i64 = 10 * 60 * 1000;
pub const RATE_LIMIT_MAX_BUCKETS: usize = 4096;
pub const REPORTS_RATE_LIMIT_MAX: usize = 5;
pub const CONTEXT_RATE_LIMIT_MAX: usize = 30;

/// Strictly bounded in-memory sliding-window rate limiter keyed by SHA-256 of client IP +
/// a process-local seed so raw client IP addresses are never stored in RAM.
#[derive(Clone)]
pub struct IpRateLimiter {
    seed: Arc<str>,
    max_requests: usize,
    window_ms: i64,
    max_buckets: usize,
    buckets: Arc<Mutex<HashMap<String, VecDeque<i64>>>>,
}

impl IpRateLimiter {
    pub fn new(max_requests: usize, window_ms: i64, max_buckets: usize) -> Self {
        let mut h = RandomState::new().build_hasher();
        h.write_i64(now_unix_ms());
        h.write_u32(std::process::id());
        let seed_a = h.finish();
        let mut h2 = RandomState::new().build_hasher();
        h2.write_u64(seed_a);
        let seed_b = h2.finish();
        Self {
            seed: Arc::from(format!("{seed_a:016x}{seed_b:016x}")),
            max_requests,
            window_ms,
            max_buckets: max_buckets.max(1),
            buckets: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn hash_client_ip(&self, ip: &str) -> String {
        sha256_hex_parts(&["dipjkt-ip:", self.seed.as_ref(), ":", ip])
    }

    /// Derive a hashed client IP bucket key from trusted proxy headers.
    /// Prefers Vercel's platform header (`x-vercel-forwarded-for`, rightmost non-empty),
    /// then `x-real-ip`, then `x-forwarded-for` (rightmost non-empty, never leftmost spoofable).
    pub fn extract_ip_key(&self, headers: &HeaderMap) -> String {
        let raw_ip = rightmost_header_value(headers, "x-vercel-forwarded-for")
            .or_else(|| {
                headers
                    .get("x-real-ip")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| rightmost_header_value(headers, "x-forwarded-for"))
            .unwrap_or_else(|| "unknown".to_string());
        self.hash_client_ip(&raw_ip)
    }

    pub fn check_and_record(
        &self,
        ip_key: &str,
        now_ms: i64,
        message: &'static str,
    ) -> Result<(), AppError> {
        let cutoff = now_ms.saturating_sub(self.window_ms);
        let mut guard = self
            .buckets
            .lock()
            .map_err(|_| AppError::internal("rate_limit", "mutex poisoned"))?;

        if !guard.contains_key(ip_key) && guard.len() >= self.max_buckets {
            guard.retain(|_, q| {
                while q.front().is_some_and(|ts| *ts <= cutoff) {
                    q.pop_front();
                }
                !q.is_empty()
            });
            while guard.len() >= self.max_buckets {
                let oldest_key = guard
                    .iter()
                    .min_by_key(|(_, q)| q.back().copied().unwrap_or(i64::MIN))
                    .map(|(k, _)| k.clone());
                match oldest_key {
                    Some(k) => {
                        guard.remove(&k);
                    }
                    None => break,
                }
            }
        }

        let q = guard.entry(ip_key.to_string()).or_default();
        while q.front().is_some_and(|ts| *ts <= cutoff) {
            q.pop_front();
        }
        if q.len() >= self.max_requests {
            return Err(AppError::too_many_requests("rateLimitExceeded", message));
        }
        q.push_back(now_ms);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn bucket_count(&self) -> usize {
        self.buckets.lock().map(|g| g.len()).unwrap_or(0)
    }
}

fn rightmost_header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(name)
        .iter()
        .rev()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(',').rev())
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff: usize = a.len() ^ b.len();
    for i in 0..max_len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= usize::from(x ^ y);
    }
    diff == 0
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
    headers: HeaderMap,
    query: Result<Query<ContextQuery>, QueryRejection>,
) -> Result<Json<LiveContext>, AppError> {
    let ip_key = state.context_rate_limiter.extract_ip_key(&headers);
    state.context_rate_limiter.check_and_record(
        &ip_key,
        now_unix_ms(),
        "Too many context refresh requests from this network — try again shortly",
    )?;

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
    let context = state
        .live_context
        .get_or_fetch_with_kecamatan(force, &kecamatan_ids)
        .await;
    Ok(Json(context))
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
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Result<impl IntoResponse, AppError> {
    let ip_key = state.reports_rate_limiter.extract_ip_key(&headers);
    state.reports_rate_limiter.check_and_record(
        &ip_key,
        now_unix_ms(),
        "Too many reports from this network — try again in a few minutes",
    )?;

    let bytes = read_body_bytes(body)?;
    let mut req: ReportCreateRequest = serde_json::from_slice(&bytes).map_err(|err| {
        AppError::bad_request(
            "invalidReportRequest",
            format!("Invalid report payload: {}", concise_serde_msg(&err)),
        )
    })?;

    req.note = req.note.trim().to_string();
    let note_len = req.note.chars().count();
    if note_len < MIN_REPORT_NOTE_CHARS {
        return Err(AppError::bad_request(
            "noteTooShort",
            format!("Note must be at least {MIN_REPORT_NOTE_CHARS} characters"),
        ));
    }
    if note_len > MAX_REPORT_NOTE_CHARS {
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
    headers: HeaderMap,
    query: Result<Query<ReportsListQuery>, QueryRejection>,
) -> Result<Json<ReportsListResponse>, AppError> {
    let Some(expected_token) = state.reports_admin_token.as_deref() else {
        return Err(AppError::forbidden(
            "reportsAccessDisabled",
            "Report inbox access is disabled",
        ));
    };

    let provided_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| {
            let (scheme, token) = raw.split_once(' ')?;
            let trimmed = token.trim();
            (scheme.eq_ignore_ascii_case("Bearer") && !trimmed.is_empty()).then_some(trimmed)
        });

    let Some(provided_token) = provided_token else {
        return Err(AppError::unauthorized(
            "unauthorized",
            "Admin authorization required",
        ));
    };
    if !constant_time_eq(expected_token.as_bytes(), provided_token.as_bytes()) {
        return Err(AppError::unauthorized(
            "unauthorized",
            "Admin authorization required",
        ));
    }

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ip_rate_limiter_prefers_rightmost_proxy_header_and_bounds_buckets() {
        let limiter = IpRateLimiter::new(2, RATE_LIMIT_WINDOW_MS, 2);

        let mut h = HeaderMap::new();
        h.insert(
            "x-forwarded-for",
            HeaderValue::from_static("1.2.3.4, 203.0.113.9"),
        );
        assert_eq!(
            limiter.extract_ip_key(&h),
            limiter.hash_client_ip("203.0.113.9")
        );

        h.insert("x-real-ip", HeaderValue::from_static("198.51.100.7"));
        assert_eq!(
            limiter.extract_ip_key(&h),
            limiter.hash_client_ip("198.51.100.7")
        );

        h.insert(
            "x-vercel-forwarded-for",
            HeaderValue::from_static("9.9.9.9, 192.0.2.5"),
        );
        assert_eq!(
            limiter.extract_ip_key(&h),
            limiter.hash_client_ip("192.0.2.5")
        );

        // Strictly bounded eviction
        assert!(limiter.check_and_record("k1", 1_000, "limit").is_ok());
        assert!(limiter.check_and_record("k2", 2_000, "limit").is_ok());
        assert_eq!(limiter.bucket_count(), 2);
        assert!(limiter.check_and_record("k3", 3_000, "limit").is_ok());
        assert_eq!(limiter.bucket_count(), 2);
        // k1 was oldest and evicted, k2 & k3 remain; k2 hits limit on second call
        assert!(limiter.check_and_record("k2", 3_500, "limit").is_ok());
        assert!(limiter.check_and_record("k2", 4_000, "limit").is_err());
    }

    #[test]
    fn constant_time_eq_handles_matching_mismatching_and_length_diffs() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreu"));
        assert!(!constant_time_eq(b"short", b"longer"));
        assert!(!constant_time_eq(b"a", &[b'a'; 257]));
    }
}
