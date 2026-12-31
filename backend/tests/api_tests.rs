use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use dipjkt_backend::data::{KecamatanData, PlacesData, TransitNetwork};
use dipjkt_backend::db::ReportStore;
use dipjkt_backend::dipml::DipmlTraffic;
use dipjkt_backend::live_context::LiveContextService;
use dipjkt_backend::{build_app, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

fn canonical_data_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../data")
}

fn test_state(db_path: &Path, static_dir: Option<PathBuf>) -> (AppState, PlacesData) {
    let data_dir = canonical_data_dir();
    let network = TransitNetwork::load_from_dir(&data_dir).expect("load transit network");
    network.validate().expect("validate transit network");
    let dipml = DipmlTraffic::load_from_dir(&data_dir).expect("load dipml traffic");
    let kecamatan = Arc::new(KecamatanData::load_from_dir(&data_dir).expect("load kecamatan"));
    let live_context = LiveContextService::with_all_urls_and_kecamatan(
        "http://127.0.0.1:1/bmkg".to_string(),
        vec![(
            dipjkt_backend::models::JakartaRegionId::Pusat,
            "http://127.0.0.1:1/bmkg".to_string(),
        )],
        "http://127.0.0.1:1/pb".to_string(),
        None,
        kecamatan,
    );
    let places = PlacesData::load_from_dir(&data_dir).expect("load places");
    places.validate().expect("validate places");
    let places_copy = places.clone();
    let store = ReportStore::open(db_path).expect("open sqlite store");
    let state = AppState::new_with_dipml(
        network,
        dipml,
        live_context,
        places,
        store,
        static_dir,
        vec!["http://localhost:5173".to_string()],
    )
    .expect("build app state");
    (state, places_copy)
}

async fn send_json(
    app: axum::Router,
    method: Method,
    uri: &str,
    body: Option<String>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    let req_body = match body {
        Some(raw) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(raw)
        }
        None => Body::empty(),
    };
    let req = builder.body(req_body).expect("build request");
    let res = app.oneshot(req).await.expect("oneshot response");
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res
        .into_body()
        .collect()
        .await
        .expect("collect body")
        .to_bytes();
    let val: Value = serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        panic!(
            "expected JSON response for {uri}, got error {e}: {}",
            String::from_utf8_lossy(&bytes)
        )
    });
    (status, headers, val)
}

fn place_endpoint(places: &PlacesData, id: &str) -> Value {
    let place = places
        .places()
        .iter()
        .find(|p| p.id == id)
        .unwrap_or_else(|| panic!("missing place {id}"));
    json!({
        "label": place.name,
        "coord": place.coord,
        "placeId": place.id,
    })
}

fn default_prefs() -> Value {
    json!({
        "maxWalkMeters": 1000,
        "allowOjolMoto": true,
        "allowOjolCar": true,
        "maxBudgetIdr": 50000,
        "maxTransfers": 2
    })
}

#[tokio::test]
async fn health_network_and_places_endpoints() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("dipjkt.db");
    let (state, _) = test_state(&db_path, None);
    let app = build_app(state);

    let (status, _, health) = send_json(app.clone(), Method::GET, "/api/health", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["status"], "ok");
    assert_eq!(health["engine"], "rust-axum-v1");
    assert_eq!(health["stopCount"], 6807);
    assert_eq!(health["lineCount"], 202);
    assert_eq!(health["placeCount"], 54);
    assert_eq!(health["reportCount"], 0);
    assert!(health["jakartaHour"].as_u64().expect("jakartaHour") <= 23);

    let (status, headers, network) =
        send_json(app.clone(), Method::GET, "/api/network", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get(header::CACHE_CONTROL).is_some());
    assert_eq!(network["lines"].as_array().expect("lines").len(), 202);
    assert_eq!(network["stops"].as_array().expect("stops").len(), 6807);
    assert_eq!(
        network["crowdedHubIds"]
            .as_array()
            .expect("crowdedHubIds")
            .len(),
        5
    );

    let (status, headers, places) = send_json(app, Method::GET, "/api/places", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get(header::CACHE_CONTROL).is_some());
    assert_eq!(places["places"].as_array().expect("places").len(), 54);
    assert_eq!(
        places["featuredPlaceIds"]
            .as_array()
            .expect("featured")
            .len(),
        10
    );
    assert_eq!(
        places["quickTrips"].as_array().expect("quickTrips").len(),
        4
    );
}

#[tokio::test]
async fn place_search_aliases_typos_and_limit_clamping() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (state, _) = test_state(&dir.path().join("dipjkt.db"), None);
    let app = build_app(state);

    for (q, expected_substring) in [
        ("GI", "Grand Indonesia"),
        ("PIM", "Pondok Indah"),
        ("Kokas", "Kota Kasablanka"),
        ("manggari", "Manggarai"),
        ("Tanjung%20Priok", "Tanjung Priok"),
        ("Tosari", "Tosari"),
        ("CSW", "CSW"),
        ("Harmoni", "Harmoni"),
        ("Stasiun%20Tebet", "Stasiun Tebet"),
    ] {
        let uri = format!("/api/places/search?q={q}");
        let (status, _, body) = send_json(app.clone(), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["source"], "curated-starter-v1");
        assert_eq!(body["unsolvedNotice"], true);
        let results = body["results"].as_array().expect("results array");
        assert!(
            results.iter().any(|p| p["name"]
                .as_str()
                .is_some_and(|name| name.contains(expected_substring))),
            "query '{q}' should match '{expected_substring}', got: {results:?}"
        );
        let mut seen = std::collections::HashSet::new();
        for p in results {
            let name = p["name"].as_str().expect("place name").to_ascii_lowercase();
            assert!(
                seen.insert(name.clone()),
                "query '{q}' returned duplicate place name '{name}': {results:?}"
            );
        }
    }

    let (status, _, empty) =
        send_json(app.clone(), Method::GET, "/api/places/search?q=", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["results"].as_array().expect("results").len(), 8);

    let (status, _, max_clamped) = send_json(
        app.clone(),
        Method::GET,
        "/api/places/search?q=&limit=99",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        max_clamped["results"].as_array().expect("results").len(),
        10
    );

    let (status, _, min_clamped) = send_json(
        app.clone(),
        Method::GET,
        "/api/places/search?q=GI&limit=0",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(min_clamped["results"].as_array().expect("results").len(), 1);

    let (status, _, bad_limit) =
        send_json(app, Method::GET, "/api/places/search?q=GI&limit=abc", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_limit["code"], "invalidQuery");
}

#[tokio::test]
async fn route_quick_trips_conditions_fallback_and_validation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (state, places) = test_state(&dir.path().join("dipjkt.db"), None);
    let app = build_app(state);

    // All 4 quick trips
    for trip in places.quick_trips() {
        let payload = json!({
            "origin": trip.origin,
            "destination": trip.destination,
            "preferences": default_prefs(),
            "conditions": []
        });
        let (status, _, body) = send_json(
            app.clone(),
            Method::POST,
            "/api/route",
            Some(payload.to_string()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "quick trip {} failed", trip.id);
        assert_eq!(body["engine"], "rust-axum-v1");
        let routes = body["routes"].as_array().expect("routes array");
        assert!(
            !routes.is_empty(),
            "quick trip {} returned empty routes",
            trip.id
        );
    }

    let kemang = place_endpoint(&places, "place-kemang");
    let gi = place_endpoint(&places, "place-gi");
    let blok_m = place_endpoint(&places, "place-blok-m");
    let kota_tua = place_endpoint(&places, "place-kota-tua");

    // Conflict: raining + inHurry + !allowOjolCar
    let conflict_req = json!({
        "origin": kemang,
        "destination": gi,
        "preferences": {
            "maxWalkMeters": 1000,
            "allowOjolMoto": true,
            "allowOjolCar": false,
            "maxBudgetIdr": 50000,
            "maxTransfers": 2
        },
        "conditions": ["raining", "inHurry"]
    });
    let (status, _, conflict_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(conflict_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !conflict_body["conflictNotes"]
            .as_array()
            .expect("conflictNotes")
            .is_empty(),
        "expected conflictNotes for raining + inHurry + !allowOjolCar"
    );

    // heavyBags promotes car over moto
    let bags_req = json!({
        "origin": kemang,
        "destination": gi,
        "preferences": default_prefs(),
        "conditions": ["heavyBags"]
    });
    let (status, _, bags_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(bags_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let routes = bags_body["routes"].as_array().expect("routes");
    let first_car_idx = routes.iter().position(|r| {
        r["legs"]
            .as_array()
            .is_some_and(|legs| legs.iter().any(|l| l["mode"] == "ojol_car"))
    });
    let first_moto_idx = routes.iter().position(|r| {
        r["legs"]
            .as_array()
            .is_some_and(|legs| legs.iter().any(|l| l["mode"] == "ojol_moto"))
    });
    assert!(
        first_car_idx.is_some(),
        "expected heavyBags to produce at least one ojol_car option"
    );
    if let (Some(car_i), Some(moto_i)) = (first_car_idx, first_moto_idx) {
        assert!(
            car_i < moto_i,
            "expected heavyBags to rank car ({car_i}) before moto ({moto_i})"
        );
    }

    // departureHour: 2 -> after hours + 24h TJ 1 not marked closedWarning
    let night_req = json!({
        "origin": blok_m,
        "destination": kota_tua,
        "preferences": default_prefs(),
        "conditions": [],
        "departureHour": 2
    });
    let (status, _, night_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(night_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(night_body["isAfterHours"], true);
    let night_routes = night_body["routes"].as_array().expect("night routes");
    assert!(!night_routes.is_empty());
    let tj1_leg = night_routes.iter().find_map(|r| {
        r["legs"]
            .as_array()
            .and_then(|legs| legs.iter().find(|l| l["lineId"] == "tj-1"))
    });
    if let Some(leg) = tj1_leg {
        assert_ne!(
            leg["closedWarning"], true,
            "24h TJ 1 must stay open at 02:00"
        );
    }

    // Strict preferences never return empty routes
    let strict_req = json!({
        "origin": kemang,
        "destination": gi,
        "preferences": {
            "maxWalkMeters": 250,
            "allowOjolMoto": false,
            "allowOjolCar": false,
            "maxBudgetIdr": 10000,
            "maxTransfers": 0
        },
        "conditions": []
    });
    let (status, _, strict_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(strict_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let strict_routes = strict_body["routes"].as_array().expect("strict routes");
    assert!(
        !strict_routes.is_empty(),
        "strict rules must still return fallback routes"
    );

    // Out-of-Jakarta -> 422
    let bandung_req = json!({
        "origin": { "label": "Bandung", "coord": [107.6191, -6.9175] },
        "destination": gi,
        "preferences": default_prefs(),
        "conditions": []
    });
    let (status, _, err_422) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(bandung_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err_422["code"], "outOfJakarta");

    // Invalid JSON -> 400
    let (status, _, err_400) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some("{\"origin\": NaN}".to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err_400["code"], "invalidRouteRequest");

    // Identical in-Jakarta coords -> 200 walk option (never empty)
    let same_spot = json!({
        "origin": kemang,
        "destination": kemang,
        "preferences": default_prefs(),
        "conditions": []
    });
    let (status, _, same_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(same_spot.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!same_body["routes"].as_array().expect("routes").is_empty());

    // Identical out-of-Jakarta coords -> 422
    let same_outside = json!({
        "origin": { "label": "Surabaya", "coord": [112.7521, -7.2575] },
        "destination": { "label": "Surabaya", "coord": [112.7521, -7.2575] },
        "preferences": default_prefs(),
        "conditions": []
    });
    let (status, _, outside_same_err) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(same_outside.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(outside_same_err["code"], "outOfJakarta");

    // Oversized body (> 64 KiB) -> 413 JSON
    let huge = format!("{{\"pad\":\"{}\"}}", "x".repeat(70 * 1024));
    let (status, headers, err_413) = send_json(app, Method::POST, "/api/route", Some(huge)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.contains("application/json")));
    assert_eq!(err_413["code"], "payloadTooLarge");
}

#[tokio::test]
async fn reports_persist_across_reopen_and_validate_inputs() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("persist.db");
    let (state, _) = test_state(&db_path, None);
    let app = build_app(state);

    // Invalid category -> 400
    let (status, _, bad_cat) = send_json(
        app.clone(),
        Method::POST,
        "/api/reports",
        Some(json!({ "category": "alienSighting", "note": "bad" }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_cat["code"], "invalidReportRequest");

    // > 1000-char note -> 400
    let too_long = "a".repeat(1001);
    let (status, _, bad_note) = send_json(
        app.clone(),
        Method::POST,
        "/api/reports",
        Some(json!({ "category": "other", "note": too_long }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_note["code"], "noteTooLong");

    // Valid first report (empty note allowed to match ReportModal)
    let (status, _, first) = send_json(
        app.clone(),
        Method::POST,
        "/api/reports",
        Some(
            json!({
                "routeId": "r-1",
                "routeSummary": "Kemang -> GI",
                "category": "wrongStop",
                "note": "   "
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(first["totalCount"], 1);
    assert_eq!(first["report"]["note"], "");
    let first_id = first["report"]["id"]
        .as_str()
        .expect("first id")
        .to_string();

    // Valid second report (exact 1000-char note)
    let exact_1000 = "b".repeat(1000);
    let (status, _, second) = send_json(
        app.clone(),
        Method::POST,
        "/api/reports",
        Some(json!({ "category": "closedEntrance", "note": exact_1000 }).to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(second["totalCount"], 2);
    let second_id = second["report"]["id"]
        .as_str()
        .expect("second id")
        .to_string();

    let (status, _, count) = send_json(app.clone(), Method::GET, "/api/reports/count", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(count["totalCount"], 2);

    let (status, _, list) = send_json(app.clone(), Method::GET, "/api/reports?limit=1", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["totalCount"], 2);
    assert_eq!(list["reports"].as_array().expect("reports").len(), 1);
    assert_eq!(list["reports"][0]["id"], second_id);

    let (status, _, full_list) = send_json(app, Method::GET, "/api/reports", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(full_list["reports"][0]["id"], second_id);
    assert_eq!(full_list["reports"][1]["id"], first_id);

    // Reopen fresh SQLite handle to confirm real disk persistence
    let reopened = ReportStore::open(&db_path).expect("reopen sqlite");
    assert_eq!(reopened.count_reports().await.expect("reopened count"), 2);
    let persisted = reopened.list_reports(10).await.expect("reopened list");
    assert_eq!(persisted[0].id, second_id);
    assert_eq!(persisted[1].id, first_id);
}

#[tokio::test]
async fn unknown_api_returns_json_404_and_spa_fallback_serves_static_files() {
    let dir = tempfile::tempdir().expect("tempdir");
    let static_dir = dir.path().join("dist");
    std::fs::create_dir_all(&static_dir).expect("create static dir");
    std::fs::write(
        static_dir.join("index.html"),
        "<!doctype html><html><body>DipJKT SPA</body></html>",
    )
    .expect("write index.html");
    std::fs::write(
        static_dir.join("maplibre-gl-worker.mjs"),
        "export const ok = true;\n",
    )
    .expect("write worker.mjs");

    let (state, _) = test_state(&dir.path().join("dipjkt.db"), Some(static_dir));
    let app = build_app(state);

    // Unknown /api/* must ALWAYS return JSON 404, never index.html
    for (method, path) in [
        (Method::GET, "/api/nope"),
        (Method::POST, "/api/nope"),
        (Method::GET, "/api"),
    ] {
        let (status, headers, err) = send_json(app.clone(), method, path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "path {path}");
        assert!(headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("application/json")));
        assert_eq!(err["code"], "notFound");
    }

    // SPA fallback serves index.html
    for path in ["/", "/routes/kemang-gi"] {
        let req = Request::builder()
            .uri(path)
            .body(Body::empty())
            .expect("build request");
        let res = app.clone().oneshot(req).await.expect("spa response");
        assert_eq!(res.status(), StatusCode::OK, "path {path}");
        let body = res.into_body().collect().await.expect("body").to_bytes();
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("DipJKT SPA"),
            "expected index.html for {path}"
        );
    }

    // JS worker file gets a valid JavaScript MIME type
    let req = Request::builder()
        .uri("/maplibre-gl-worker.mjs")
        .body(Body::empty())
        .expect("build worker request");
    let res = app.oneshot(req).await.expect("worker response");
    assert_eq!(res.status(), StatusCode::OK);
    let ct = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        ct.contains("javascript"),
        "expected JS MIME type for .mjs worker, got '{ct}'"
    );
}

#[tokio::test]
async fn context_fallback_and_dipml_route_fields() {
    use dipjkt_backend::models::{
        FloodSeverity, FloodZone, LiveContext, LiveContextSource, LiveFloods, LiveWeather,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let (state, places) = test_state(&dir.path().join("dipjkt.db"), None);
    let app = build_app(state.clone());

    // 1. Offline /api/context returns honest unavailable fallback (no network required)
    let (status, _, ctx) = send_json(app.clone(), Method::GET, "/api/context", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ctx["source"], "offline");
    assert!(ctx["weather"].is_null());
    assert!(ctx["floods"].is_null());
    assert_eq!(ctx["errors"].as_array().expect("errors").len(), 2);

    // 2. Wed 18:00 vs Sun 18:00 vs Sun 08:00 CFD on GI -> Kota Tua
    let gi = place_endpoint(&places, "place-gi");
    let kota_tua = place_endpoint(&places, "place-kota-tua");

    let wed_req = json!({
        "origin": gi,
        "destination": kota_tua,
        "preferences": default_prefs(),
        "conditions": [],
        "dayOfWeek": 2,
        "departureHour": 18
    });
    let (status, _, wed) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(wed_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let wed_car = wed["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("wed car");
    assert_eq!(wed_car["dipml"]["ganjilGenapAffected"], true);
    assert_eq!(wed_car["legs"][0]["dipml"]["isGanjilGenapActive"], true);

    let sun_req = json!({
        "origin": gi,
        "destination": kota_tua,
        "preferences": default_prefs(),
        "conditions": [],
        "dayOfWeek": 6,
        "departureHour": 18
    });
    let (status, _, sun) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(sun_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let sun_car = sun["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("sun car");
    assert_eq!(sun_car["dipml"]["ganjilGenapAffected"], false);
    assert!(
        wed_car["totalDurationMin"][1].as_u64().unwrap()
            > sun_car["totalDurationMin"][1].as_u64().unwrap()
    );

    let cfd_req = json!({
        "origin": gi,
        "destination": kota_tua,
        "preferences": default_prefs(),
        "conditions": [],
        "dayOfWeek": 6,
        "departureHour": 8
    });
    let (status, _, cfd) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(cfd_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cfd_car = cfd["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("cfd car");
    assert_eq!(cfd_car["dipml"]["cfdAffected"], true);

    // 3. Cached live context enriches POST /api/route non-blockingly when caller omits fields
    state
        .live_context
        .set_cached(LiveContext {
            source: LiveContextSource::Backend,
            fetched_at: Some("2026-12-29T12:00:00Z".to_string()),
            weather: Some(LiveWeather {
                available: true,
                provider: "BMKG".to_string(),
                area_name: "Jakarta Pusat".to_string(),
                condition: "Heavy Rain".to_string(),
                weather_code: Some(63),
                temp_c: Some(26.0),
                humidity_pct: Some(90.0),
                is_raining: true,
                is_heavy_rain: true,
                observed_at: None,
                attribution: "BMKG".to_string(),
            }),
            floods: Some(LiveFloods {
                available: true,
                provider: "PetaBencana.id".to_string(),
                active_count: 1,
                max_severity: FloodSeverity::Moderate,
                zones: vec![FloodZone {
                    id: "z-1".to_string(),
                    name: "Thamrin Flood".to_string(),
                    severity: FloodSeverity::Moderate,
                    lat: -6.1950,
                    lng: 106.8208,
                    radius_km: 0.8,
                    polygon: None,
                }],
                attribution: "PetaBencana.id".to_string(),
            }),
            regions: None,
            kecamatan_weather: None,
            alerts: None,
            errors: None,
        })
        .await;

    let (status, _, enriched) =
        send_json(app, Method::POST, "/api/route", Some(sun_req.to_string())).await;
    assert_eq!(status, StatusCode::OK);
    let enriched_car = enriched["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("enriched car");
    assert_eq!(enriched_car["dipml"]["liveWeatherUsed"], true);
    assert_eq!(enriched_car["dipml"]["rainAdjusted"], true);
    assert_eq!(enriched_car["dipml"]["floodSeverity"], "moderate");
}

#[tokio::test]
async fn conditions_override_saved_preferences_with_honest_violations() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (state, _) = test_state(&dir.path().join("dipjkt.db"), None);
    let app = build_app(state);

    let tight_prefs = json!({
        "maxWalkMeters": 400,
        "allowOjolMoto": true,
        "allowOjolCar": true,
        "maxBudgetIdr": 10000,
        "maxTransfers": 0
    });

    // Raining overrides tight maxBudget+maxTransfers on Thamrin City -> Blok M (GoCar+MRT ranks #1 honestly labeled fallback)
    let rain_req = json!({
        "origin": { "label": "Thamrin City", "coord": [106.8172, -6.1945] },
        "destination": { "label": "Blok M", "coord": [106.7981, -6.2445] },
        "preferences": tight_prefs,
        "conditions": ["raining"],
        "dayOfWeek": 2,
        "departureHour": 18,
        "useLiveContext": false
    });
    let (status, _, rain_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(rain_req.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let top_rain = &rain_body["routes"][0];
    assert!(top_rain["legs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["mode"] == "mrt"));
    assert_eq!(top_rain["tier"], "fallback");
    assert!(!top_rain["violations"].as_array().unwrap().is_empty());

    // Heavy bags overrides tight maxBudget=Rp10k on Tanah Abang -> Kuningan (GoCar ranks #1)
    let bags_req = json!({
        "origin": { "label": "Tanah Abang", "coord": [106.8108, -6.1856] },
        "destination": { "label": "Kuningan", "coord": [106.8295, -6.2248] },
        "preferences": tight_prefs,
        "conditions": ["heavyBags"],
        "dayOfWeek": 2,
        "departureHour": 18,
        "useLiveContext": false
    });
    let (status, _, bags_body) =
        send_json(app, Method::POST, "/api/route", Some(bags_req.to_string())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bags_body["routes"][0]["id"], "route-ojol-car-direct");
    assert!(bags_body["routes"][0]["violations"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["rule"] == "maxBudget"));
}

#[tokio::test]
async fn split_weather_regions_and_alerts_enrich_routes_via_cache() {
    use dipjkt_backend::models::{
        JakartaRegionId, LiveContext, LiveContextSource, RegionWeather, WeatherAlert,
        WeatherAlertSeverity,
    };
    use std::collections::BTreeMap;

    let dir = tempfile::tempdir().expect("tempdir");
    let (state, places) = test_state(&dir.path().join("dipjkt.db"), None);
    let mut regions = BTreeMap::new();
    regions.insert(
        JakartaRegionId::Selatan,
        RegionWeather {
            id: JakartaRegionId::Selatan,
            area_name: "Jakarta Selatan".to_string(),
            lat: -6.2338,
            lng: 106.8555,
            condition: "Mostly Cloudy".to_string(),
            weather_code: Some(3),
            temp_c: Some(31.0),
            humidity_pct: Some(72.0),
            is_raining: false,
            is_heavy_rain: false,
            observed_at: None,
            slots: None,
            kecamatan_id: None,
            kecamatan_name: None,
            kota: Some(JakartaRegionId::Selatan),
            adm4: None,
        },
    );
    regions.insert(
        JakartaRegionId::Utara,
        RegionWeather {
            id: JakartaRegionId::Utara,
            area_name: "Jakarta Utara".to_string(),
            lat: -6.1220,
            lng: 106.8000,
            condition: "Light Rain".to_string(),
            weather_code: Some(61),
            temp_c: Some(29.0),
            humidity_pct: Some(86.0),
            is_raining: true,
            is_heavy_rain: false,
            observed_at: None,
            slots: None,
            kecamatan_id: None,
            kecamatan_name: None,
            kota: Some(JakartaRegionId::Utara),
            adm4: None,
        },
    );
    state
        .live_context
        .set_cached(LiveContext {
            source: LiveContextSource::Backend,
            fetched_at: Some("2026-12-30T07:00:00Z".to_string()),
            weather: None,
            floods: None,
            regions: Some(regions),
            kecamatan_weather: None,
            alerts: Some(vec![WeatherAlert {
                id: "cap-test".to_string(),
                title: "Storm".to_string(),
                severity: WeatherAlertSeverity::Moderate,
                event: "Thunderstorm".to_string(),
                kecamatan: vec!["TAMAN SARI".to_string()],
                primary_kecamatan: None,
                spread_kecamatan: None,
                affected_kota: None,
                expires_at: None,
                polygons: Some(vec![vec![
                    [106.79, -6.16],
                    [106.84, -6.16],
                    [106.84, -6.11],
                    [106.79, -6.11],
                    [106.79, -6.16],
                ]]),
            }]),
            errors: None,
        })
        .await;

    let app = build_app(state);
    let blok_m = place_endpoint(&places, "place-blok-m");
    let kota_tua = place_endpoint(&places, "place-kota-tua");
    let req = json!({
        "origin": blok_m,
        "destination": kota_tua,
        "preferences": {
            "maxWalkMeters": 1000,
            "allowOjolMoto": true,
            "allowOjolCar": true,
            "maxBudgetIdr": 150000,
            "maxTransfers": 2
        },
        "conditions": [],
        "dayOfWeek": 2,
        "departureHour": 14
    });
    let (status, _, body) = send_json(app, Method::POST, "/api/route", Some(req.to_string())).await;
    assert_eq!(status, StatusCode::OK);
    let top = &body["routes"][0];
    assert_eq!(top["dipml"]["startRegionId"], "selatan");
    assert_eq!(top["dipml"]["endRegionId"], "utara");
    assert_eq!(top["dipml"]["weatherSplit"], true);
    assert_eq!(top["dipml"]["stormAlert"], "Thunderstorm (TAMAN SARI)");
}

#[tokio::test]
async fn context_query_reuses_kecamatan_cache_and_route_uses_exact_weather() {
    use dipjkt_backend::models::{
        JakartaRegionId, LiveContext, LiveContextSource, RegionWeather, WeatherAlert,
        WeatherAlertSeverity,
    };
    use std::collections::BTreeMap;

    let dir = tempfile::tempdir().expect("tempdir");
    let (state, _) = test_state(&dir.path().join("dipjkt.db"), None);

    let mut regions = BTreeMap::new();
    regions.insert(
        JakartaRegionId::Selatan,
        RegionWeather {
            id: JakartaRegionId::Selatan,
            area_name: "Jakarta Selatan".to_string(),
            lat: -6.2338,
            lng: 106.8555,
            condition: "Mostly Cloudy".to_string(),
            weather_code: Some(3),
            temp_c: Some(30.0),
            humidity_pct: Some(74.0),
            is_raining: false,
            is_heavy_rain: false,
            observed_at: Some("2026-12-30 18:00:00".to_string()),
            slots: None,
            kecamatan_id: None,
            kecamatan_name: None,
            kota: Some(JakartaRegionId::Selatan),
            adm4: None,
        },
    );
    let mut kec_weather = BTreeMap::new();
    kec_weather.insert(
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
    state
        .live_context
        .set_cached(LiveContext {
            source: LiveContextSource::Backend,
            fetched_at: Some("2026-12-30T11:00:00Z".to_string()),
            weather: None,
            floods: None,
            regions: Some(regions),
            kecamatan_weather: Some(kec_weather),
            alerts: Some(vec![WeatherAlert {
                id: "cap-mixed".to_string(),
                title: "Storm".to_string(),
                severity: WeatherAlertSeverity::Moderate,
                event: "Hujan Lebat".to_string(),
                kecamatan: vec!["BABAKAN MADANG".to_string(), "JAGAKARSA".to_string()],
                primary_kecamatan: Some(vec!["JAGAKARSA".to_string()]),
                spread_kecamatan: None,
                affected_kota: Some(vec![JakartaRegionId::Selatan]),
                expires_at: None,
                polygons: None,
            }]),
            errors: None,
        })
        .await;

    let app = build_app(state);
    // GET /api/context with SMAN 49 -> GI query returns cached Jagakarsa exact weather immediately
    let (status, _, ctx) = send_json(
        app.clone(),
        Method::GET,
        "/api/context?origLat=-6.32474&origLng=106.81981&destLat=-6.1950&destLng=106.8208&kecamatan=jaksel-jagakarsa,invalid-id",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        ctx["kecamatanWeather"]["jaksel-jagakarsa"]["kecamatanName"],
        "Jagakarsa"
    );
    assert!(ctx["kecamatanWeather"]["invalid-id"].is_null());

    // POST /api/route enriches non-blockingly with cached exact Jagakarsa rain + strips Bogor name from alert
    let req = json!({
        "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
        "destination": { "label": "Grand Indonesia", "coord": [106.8208, -6.1950] },
        "preferences": default_prefs(),
        "conditions": [],
        "dayOfWeek": 2,
        "departureHour": 18
    });
    let (status, _, body) = send_json(app, Method::POST, "/api/route", Some(req.to_string())).await;
    assert_eq!(status, StatusCode::OK);
    let top = &body["routes"][0];
    assert_eq!(top["dipml"]["startKecamatanId"], "jaksel-jagakarsa");
    assert_eq!(top["dipml"]["startKecamatanName"], "Jagakarsa");
    assert_eq!(top["dipml"]["endKecamatanId"], "jaksel-setiabudi");
    assert_eq!(top["dipml"]["weatherSplit"], true);
    assert_eq!(top["dipml"]["stormAlert"], "Hujan Lebat (JAGAKARSA)");
    assert_eq!(top["legs"][0]["dipml"]["regionLabel"], "Jagakarsa");
    assert_eq!(top["legs"][0]["dipml"]["legRaining"], true);
}

#[tokio::test]
async fn live_rain_api_picks_ojol_car_over_moto_on_sman49_to_ancol() {
    use dipjkt_backend::models::{
        JakartaRegionId, LiveContext, LiveContextSource, RegionWeather, WeatherAlert,
        WeatherAlertSeverity,
    };
    use std::collections::BTreeMap;

    let dir = tempfile::tempdir().expect("tempdir");
    let (state, places) = test_state(&dir.path().join("dipjkt.db"), None);
    let ancol = place_endpoint(&places, "place-ancol");

    let mut regions = BTreeMap::new();
    for id in JakartaRegionId::ALL {
        let (lat, lng) = id.lat_lng();
        regions.insert(
            id,
            RegionWeather {
                id,
                area_name: id.area_name().to_string(),
                lat,
                lng,
                condition: "Partly Cloudy".to_string(),
                weather_code: Some(2),
                temp_c: Some(30.0),
                humidity_pct: Some(72.0),
                is_raining: false,
                is_heavy_rain: false,
                observed_at: Some("2026-12-31 17:00:00".to_string()),
                slots: None,
                kecamatan_id: None,
                kecamatan_name: None,
                kota: Some(id),
                adm4: None,
            },
        );
    }
    let mut kec_weather = BTreeMap::new();
    kec_weather.insert(
        "jaksel-jagakarsa".to_string(),
        RegionWeather {
            id: JakartaRegionId::Selatan,
            area_name: "Jagakarsa".to_string(),
            lat: -6.32537,
            lng: 106.81925,
            condition: "Thunderstorm".to_string(),
            weather_code: Some(95),
            temp_c: Some(26.0),
            humidity_pct: Some(94.0),
            is_raining: true,
            is_heavy_rain: true,
            observed_at: Some("2026-12-31 17:00:00".to_string()),
            slots: None,
            kecamatan_id: Some("jaksel-jagakarsa".to_string()),
            kecamatan_name: Some("Jagakarsa".to_string()),
            kota: Some(JakartaRegionId::Selatan),
            adm4: Some("31.74.09.1001".to_string()),
        },
    );
    state
        .live_context
        .set_cached(LiveContext {
            source: LiveContextSource::Backend,
            fetched_at: Some("2026-12-31T10:00:00Z".to_string()),
            weather: None,
            floods: None,
            regions: Some(regions),
            kecamatan_weather: Some(kec_weather),
            alerts: Some(vec![WeatherAlert {
                id: "cap-jagakarsa-thunderstorm".to_string(),
                title: "Thunderstorm".to_string(),
                severity: WeatherAlertSeverity::Moderate,
                event: "Hujan Lebat dan Petir".to_string(),
                kecamatan: vec!["JAGAKARSA".to_string()],
                primary_kecamatan: Some(vec!["JAGAKARSA".to_string()]),
                spread_kecamatan: None,
                affected_kota: Some(vec![JakartaRegionId::Selatan]),
                expires_at: None,
                polygons: None,
            }]),
            errors: None,
        })
        .await;

    let app = build_app(state);
    let req = json!({
        "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
        "destination": ancol,
        "preferences": default_prefs(),
        "conditions": [],
        "dayOfWeek": 3,
        "departureHour": 17,
        "useLiveContext": true
    });
    let (status, _, body) = send_json(app, Method::POST, "/api/route", Some(req.to_string())).await;
    assert_eq!(status, StatusCode::OK);
    let routes = body["routes"].as_array().expect("routes");
    let top = &routes[0];
    assert!(
        top["legs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["mode"] == "ojol_car"),
        "expected #1 route on stormy SMAN 49 -> Ancol to use ojol_car, got {} ({:?})",
        top["id"],
        top["violations"]
    );
    for r in routes {
        let moto_wet = r["legs"].as_array().unwrap().iter().any(|l| {
            l["mode"] == "ojol_moto"
                && (l["dipml"]["legRaining"] == true || !l["dipml"]["stormAlert"].is_null())
        });
        let has_hard_cc = r["violations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["rule"] == "conditionConflict" && v["severity"] == "hard");
        assert_eq!(
            has_hard_cc, moto_wet,
            "route {} ConditionConflict mismatch (moto_wet={moto_wet}, violations={:?})",
            r["id"], r["violations"]
        );
    }
}
