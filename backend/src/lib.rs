pub mod config;
pub mod data;
pub mod db;
pub mod dipml;
pub mod error;
pub mod geo;
pub mod live_context;
pub mod models;
pub mod places;
pub mod router;
pub mod routes;

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Request};
use axum::http::{header, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::Router;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;

use crate::config::AppConfig;
use crate::data::{DataError, KecamatanData, PlacesData, TransitNetwork};
use crate::db::{DbError, ReportStore};
use crate::dipml::DipmlTraffic;
use crate::error::AppError;
use crate::live_context::LiveContextService;
use crate::places::{CuratedPlaceGeocoder, HybridPlaceGeocoder, PlaceGeocoder};
use crate::router::RoutingGraph;

pub const MAX_BODY_BYTES: usize = 64 * 1024;

#[derive(Debug)]
pub enum StartupError {
    Data(DataError),
    Db(DbError),
    Serialize(serde_json::Error),
}

impl std::fmt::Display for StartupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Data(err) => write!(f, "failed to load canonical transit data: {err}"),
            Self::Db(err) => write!(f, "failed to initialize database: {err}"),
            Self::Serialize(err) => write!(f, "failed to serialize startup payload: {err}"),
        }
    }
}

impl std::error::Error for StartupError {}

impl From<DataError> for StartupError {
    fn from(err: DataError) -> Self {
        Self::Data(err)
    }
}

impl From<DbError> for StartupError {
    fn from(err: DbError) -> Self {
        Self::Db(err)
    }
}

impl From<serde_json::Error> for StartupError {
    fn from(err: serde_json::Error) -> Self {
        Self::Serialize(err)
    }
}

#[derive(Clone)]
pub struct AppState {
    pub version: String,
    pub network: Arc<TransitNetwork>,
    pub routing_graph: Arc<RoutingGraph>,
    pub dipml: Arc<DipmlTraffic>,
    pub kecamatan: Arc<KecamatanData>,
    pub live_context: LiveContextService,
    pub places: Arc<PlacesData>,
    pub geocoder: Arc<dyn PlaceGeocoder>,
    pub reports: ReportStore,
    pub reports_admin_token: Option<String>,
    pub reports_rate_limiter: routes::IpRateLimiter,
    pub context_rate_limiter: routes::IpRateLimiter,
    pub network_json: Bytes,
    pub places_json: Bytes,
    pub static_dir: Option<PathBuf>,
    pub allowed_origins: Vec<String>,
}

impl AppState {
    pub fn new(
        network: TransitNetwork,
        places: PlacesData,
        reports: ReportStore,
        static_dir: Option<PathBuf>,
        allowed_origins: Vec<String>,
    ) -> Result<Self, StartupError> {
        Self::new_with_dipml(
            network,
            DipmlTraffic::neutral(),
            LiveContextService::new(),
            places,
            reports,
            static_dir,
            allowed_origins,
        )
    }

    pub fn new_with_dipml(
        network: TransitNetwork,
        dipml: DipmlTraffic,
        live_context: LiveContextService,
        places: PlacesData,
        reports: ReportStore,
        static_dir: Option<PathBuf>,
        allowed_origins: Vec<String>,
    ) -> Result<Self, StartupError> {
        let geocoder: Arc<dyn PlaceGeocoder> =
            Arc::new(CuratedPlaceGeocoder::from_places_network_and_kecamatan(
                &places,
                &network,
                &live_context.kecamatan_data,
            ));
        Self::new_with_dipml_and_geocoder(
            network,
            dipml,
            live_context,
            places,
            geocoder,
            reports,
            static_dir,
            allowed_origins,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn new_with_dipml_and_geocoder(
        network: TransitNetwork,
        dipml: DipmlTraffic,
        live_context: LiveContextService,
        places: PlacesData,
        geocoder: Arc<dyn PlaceGeocoder>,
        reports: ReportStore,
        static_dir: Option<PathBuf>,
        allowed_origins: Vec<String>,
    ) -> Result<Self, StartupError> {
        let routing_graph = RoutingGraph::build(&network);
        let kecamatan = Arc::clone(&live_context.kecamatan_data);
        let dipml = Arc::new(dipml);
        let network_json = Bytes::from(serde_json::to_vec(&network.payload)?);
        let places_json = Bytes::from(serde_json::to_vec(&places.payload)?);

        Ok(Self {
            version: env!("CARGO_PKG_VERSION").to_string(),
            network: Arc::new(network),
            routing_graph: Arc::new(routing_graph),
            dipml,
            kecamatan,
            live_context,
            places: Arc::new(places),
            geocoder,
            reports,
            reports_admin_token: None,
            reports_rate_limiter: routes::IpRateLimiter::new(
                routes::REPORTS_RATE_LIMIT_MAX,
                routes::RATE_LIMIT_WINDOW_MS,
                routes::RATE_LIMIT_MAX_BUCKETS,
            ),
            context_rate_limiter: routes::IpRateLimiter::new(
                routes::CONTEXT_RATE_LIMIT_MAX,
                routes::RATE_LIMIT_WINDOW_MS,
                routes::RATE_LIMIT_MAX_BUCKETS,
            ),
            network_json,
            places_json,
            static_dir,
            allowed_origins,
        })
    }

    /// Override the active place geocoder (useful for isolated FTS5 integration tests).
    pub fn with_geocoder(mut self, geocoder: Arc<dyn PlaceGeocoder>) -> Self {
        self.geocoder = geocoder;
        self
    }

    /// Configure the admin bearer token required for `GET /api/reports`.
    pub fn with_reports_admin_token(mut self, token: impl Into<String>) -> Self {
        let trimmed = token.into().trim().to_string();
        self.reports_admin_token = (!trimmed.is_empty()).then_some(trimmed);
        self
    }

    /// Build application state using local SQLite (kept synchronous for existing callers/tests).
    pub fn from_config(config: &AppConfig) -> Result<Self, StartupError> {
        let network = TransitNetwork::load_from_dir(&config.data_dir)?;
        network.validate()?;
        let dipml = DipmlTraffic::load_from_dir(&config.data_dir)?;
        let kecamatan = Arc::new(KecamatanData::load_optional_from_dir(&config.data_dir));
        let places = PlacesData::load_from_dir(&config.data_dir)?;
        places.validate()?;
        let reports = ReportStore::open(&config.db_path)?;
        let layer1 =
            CuratedPlaceGeocoder::from_places_network_and_kecamatan(&places, &network, &kecamatan);
        let places_db_path = resolve_places_db_path(&config.data_dir);
        let geocoder = HybridPlaceGeocoder::open_or_fallback(layer1, &places_db_path);

        let mut state = Self::new_with_dipml_and_geocoder(
            network,
            dipml,
            LiveContextService::with_kecamatan(kecamatan),
            places,
            geocoder,
            reports,
            config.static_dir.clone(),
            config.allowed_origins.clone(),
        )?;
        state.reports_admin_token = config.reports_admin_token.clone();
        Ok(state)
    }

    /// Build application state asynchronously, selecting Turso when configured or SQLite otherwise.
    pub async fn from_config_async(config: &AppConfig) -> Result<Self, StartupError> {
        let network = TransitNetwork::load_from_dir(&config.data_dir)?;
        network.validate()?;
        let dipml = DipmlTraffic::load_from_dir(&config.data_dir)?;
        let kecamatan = Arc::new(KecamatanData::load_optional_from_dir(&config.data_dir));
        let places = PlacesData::load_from_dir(&config.data_dir)?;
        places.validate()?;
        let reports = ReportStore::from_config(config).await?;
        let layer1 =
            CuratedPlaceGeocoder::from_places_network_and_kecamatan(&places, &network, &kecamatan);
        let places_db_path = resolve_places_db_path(&config.data_dir);
        let geocoder = HybridPlaceGeocoder::open_or_fallback(layer1, &places_db_path);

        let mut state = Self::new_with_dipml_and_geocoder(
            network,
            dipml,
            LiveContextService::with_kecamatan(kecamatan),
            places,
            geocoder,
            reports,
            config.static_dir.clone(),
            config.allowed_origins.clone(),
        )?;
        state.reports_admin_token = config.reports_admin_token.clone();
        Ok(state)
    }
}

fn resolve_places_db_path(data_dir: &std::path::Path) -> PathBuf {
    match std::env::var("PLACES_DB_PATH") {
        Ok(raw) if !raw.trim().is_empty() => PathBuf::from(raw.trim()),
        _ => data_dir.join("jakarta_places.db"),
    }
}

const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; worker-src 'self' blob:; child-src 'self' blob:; connect-src 'self' https://tiles.openfreemap.org https://*.openfreemap.org https://basemaps.cartocdn.com https://*.basemaps.cartocdn.com https://api.bmkg.go.id https://data.petabencana.id https://valhalla1.openstreetmap.de https://routing.openstreetmap.de https://router.project-osrm.org; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";
const PERMISSIONS_POLICY: &str = "geolocation=(self), camera=(), microphone=()";

pub fn build_app(state: AppState) -> Router {
    let cors = build_cors_layer(&state.allowed_origins);

    let api_router = Router::new()
        .route("/api/health", get(routes::health))
        .route("/api/network", get(routes::get_network))
        .route("/api/places", get(routes::get_places))
        .route("/api/places/search", get(routes::search_places))
        .route("/api/context", get(routes::get_context))
        .route("/api/route", post(routes::post_route))
        .route(
            "/api/reports",
            post(routes::post_report).get(routes::list_reports),
        )
        .route("/api/reports/count", get(routes::get_reports_count))
        .route("/api", any(routes::api_not_found))
        .route("/api/{*rest}", any(routes::api_not_found))
        .with_state(state.clone())
        .layer(cors);

    let mut router = Router::new().merge(api_router);

    if let Some(dir) = state.static_dir.as_ref().filter(|p| p.is_dir()) {
        let index_file = dir.join("index.html");
        if index_file.is_file() {
            let serve_dir = ServeDir::new(dir).fallback(ServeFile::new(index_file));
            router = router.fallback_service(serve_dir);
        } else {
            tracing::warn!(
                static_dir = %dir.display(),
                "STATIC_DIR exists but index.html was not found; static SPA serving disabled"
            );
        }
    }

    router
        .layer(middleware::from_fn(normalize_js_mime_for_workers))
        .layer(middleware::from_fn(apply_security_headers))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(MAX_BODY_BYTES))
        .layer(middleware::from_fn(json_payload_too_large))
        .layer(TraceLayer::new_for_http())
}

fn build_cors_layer(origins: &[String]) -> CorsLayer {
    let layer = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE, header::ACCEPT, header::AUTHORIZATION]);

    if origins.iter().any(|o| o == "*") {
        return layer.allow_origin(Any);
    }

    let parsed: Vec<HeaderValue> = origins
        .iter()
        .filter_map(|raw| match HeaderValue::from_str(raw) {
            Ok(val) => Some(val),
            Err(err) => {
                tracing::warn!(origin = %raw, error = %err, "ignoring invalid ALLOWED_ORIGINS entry");
                None
            }
        })
        .collect();

    if parsed.is_empty() {
        layer
    } else {
        layer.allow_origin(AllowOrigin::list(parsed))
    }
}

async fn apply_security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static(PERMISSIONS_POLICY),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CONTENT_SECURITY_POLICY),
    );
    res
}

async fn json_payload_too_large(req: Request, next: Next) -> Response {
    let res = next.run(req).await;
    if res.status() == StatusCode::PAYLOAD_TOO_LARGE {
        let is_json = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("application/json"));
        if !is_json {
            return AppError::payload_too_large().into_response();
        }
    }
    res
}

async fn normalize_js_mime_for_workers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_ascii_lowercase();
    let is_js_module = path.ends_with(".js") || path.ends_with(".mjs");
    let mut res = next.run(req).await;
    if is_js_module && res.status().is_success() {
        let needs_fix = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_none_or(|ct| ct.starts_with("application/octet-stream") || ct.trim().is_empty());
        if needs_fix {
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/javascript; charset=utf-8"),
            );
        }
    }

    if res.status().is_success() && !path.starts_with("/api") {
        let is_shell = path == "/"
            || path == "/index.html"
            || path == "/sw.js"
            || path == "/registersw.js"
            || path == "/manifest.webmanifest";
        let is_hashed = path.starts_with("/assets/") || path.starts_with("/workbox-");
        if is_shell {
            res.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache, no-store, must-revalidate"),
            );
        } else if is_hashed {
            res.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
        }
    }

    res
}
