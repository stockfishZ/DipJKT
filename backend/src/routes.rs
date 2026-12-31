use std::collections::HashSet;

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;

use crate::data::KecamatanData;
use crate::error::AppError;
use crate::live_context::MAX_KECAMATAN_PER_REQUEST;
use crate::models::{
    HealthResponse, LiveContext, PlaceSearchResponse, ReportCountResponse, ReportCreateRequest,
    ReportCreateResponse, ReportsListResponse, RouteRequest, ENGINE_ID,
};
use crate::router;
use crate::AppState;

const DEFAULT_PLACE_SEARCH_LIMIT: usize = 8;
const MAX_PLACE_SEARCH_LIMIT: usize = 20;
const DEFAULT_REPORT_LIST_LIMIT: usize = 20;
const MAX_REPORT_LIST_LIMIT: usize = 100;
const MAX_REPORT_NOTE_CHARS: usize = 1000;
const MAX_ROUTE_ID_CHARS: usize = 128;
const MAX_ROUTE_SUMMARY_CHARS: usize = 256;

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
    let results = state.geocoder.search(&params.q, limit);

    Ok(Json(PlaceSearchResponse {
        query: params.q,
        results,
        source: state.geocoder.source_id().to_string(),
        unsolved_notice: state.geocoder.is_unsolved_starter(),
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
    Ok(Json(
        state
            .live_context
            .get_or_fetch_with_kecamatan(force, &kecamatan_ids)
            .await,
    ))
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
    let mut effective_req = req.clone();
    if effective_req.use_live_context.unwrap_or(true) {
        if effective_req.live_rain.is_none()
            || effective_req.live_heavy_rain.is_none()
            || effective_req.flood_zones.is_none()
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
                if effective_req.flood_zones.is_none() {
                    if let Some(floods) = cached.floods.as_ref().filter(|f| f.available) {
                        effective_req.flood_zones = Some(floods.zones.clone());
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
        if effective_req.kecamatan_weather.is_none() && !state.kecamatan.is_empty() {
            let ids = collect_route_kecamatan_ids(
                &state.kecamatan,
                Some((req.origin.coord[1], req.origin.coord[0])),
                Some((req.destination.coord[1], req.destination.coord[0])),
                None,
                &[0.25, 0.5, 0.75],
            );
            let cached_kec = state.live_context.get_cached_kecamatan_only(&ids).await;
            if !cached_kec.is_empty() {
                effective_req.kecamatan_weather = Some(cached_kec);
            }
        }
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
