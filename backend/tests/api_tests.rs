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
    assert_eq!(health["placesSource"], "curated-layer1-v2");
    assert!(health.get("placesCount").is_none());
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
        assert_eq!(body["source"], "curated-layer1-v2");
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
    assert_eq!(empty["results"].as_array().expect("results").len(), 10);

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
async fn place_search_layer1_expansions_and_hybrid_fts5_endpoint() {
    use dipjkt_backend::places::{CuratedPlaceGeocoder, HybridPlaceGeocoder};
    use rusqlite::{params, Connection};

    let dir = tempfile::tempdir().expect("tempdir");
    let (base_state, _) = test_state(&dir.path().join("dipjkt.db"), None);
    let layer1_app = build_app(base_state.clone());

    // Layer 1 upgrades: Sbr./SMAN 49, kecamatan, Damerau-Levenshtein, district EN/ID
    for (uri, expected_name) in [
        ("/api/places/search?q=sman%2049", "SMAN 49"),
        ("/api/places/search?q=sbr%20sman%2049", "Sbr. SMAN 49"),
        ("/api/places/search?q=seberang%20sman%2049", "Sbr. SMAN 49"),
        ("/api/places/search?q=across%20sman%2049", "Sbr. SMAN 49"),
        ("/api/places/search?q=sman%2049%20jaksel", "SMAN 49"),
        ("/api/places/search?q=jagakarsa", "Jagakarsa"),
        ("/api/places/search?q=moans", "Monumen Nasional (Monas)"),
        ("/api/places/search?q=grand%20indonseia", "Grand Indonesia"),
        ("/api/places/search?q=st%20tebet", "Stasiun Tebet"),
        ("/api/places/search?q=ps%20minggu", "Pasar Minggu"),
        ("/api/places/search?q=tj%20priok", "Tanjung Priok"),
    ] {
        let (status, _, body) = send_json(layer1_app.clone(), Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK, "{uri}");
        assert_eq!(body["source"], "curated-layer1-v2");
        assert_eq!(body["unsolvedNotice"], true);
        let first_name = body["results"][0]["name"].as_str().expect("first name");
        assert_eq!(first_name, expected_name, "uri={uri}, body={body}");
    }

    let (_, _, bundaran_body) = send_json(
        layer1_app.clone(),
        Method::GET,
        "/api/places/search?q=bundran%20hi",
        None,
    )
    .await;
    assert!(
        bundaran_body["results"]
            .as_array()
            .expect("results")
            .iter()
            .any(|p| p["name"]
                .as_str()
                .is_some_and(|n| n.contains("Bundaran HI"))
                || p["aliases"].as_array().is_some_and(|al| al.iter().any(|a| a
                    .as_str()
                    .is_some_and(|s| s.to_ascii_lowercase().contains("bundaran hi"))))),
        "bundran hi body={bundaran_body}"
    );

    let (_, _, jagakarsa_body) = send_json(
        layer1_app,
        Method::GET,
        "/api/places/search?q=jagakarsa",
        None,
    )
    .await;
    assert_eq!(jagakarsa_body["results"][0]["category"], "kecamatan");

    // Temporary real FTS5 SQLite fixture DB
    let fts_path = dir.path().join("jakarta_places.db");
    {
        let conn = Connection::open(&fts_path).expect("create fts fixture");
        conn.execute_batch(
            "CREATE TABLE places_meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE places (
                 id TEXT PRIMARY KEY,
                 name TEXT NOT NULL,
                 norm_name TEXT NOT NULL,
                 category TEXT NOT NULL,
                 district TEXT NOT NULL,
                 sub_area TEXT NOT NULL DEFAULT '',
                 lat REAL NOT NULL,
                 lng REAL NOT NULL,
                 priority INTEGER NOT NULL,
                 source TEXT NOT NULL,
                 aliases TEXT NOT NULL DEFAULT ''
             );
             CREATE VIRTUAL TABLE places_fts USING fts5(
                 norm_name, aliases, sub_area, district_search,
                 content='', tokenize='unicode61 remove_diacritics 2'
             );
             INSERT INTO places_meta (key, value) VALUES
                 ('version', 'jakarta-fts5-v1'),
                 ('total_count', '4');",
        )
        .expect("fts schema");
        struct FixtureRow {
            id: &'static str,
            name: &'static str,
            norm_name: &'static str,
            category: &'static str,
            district: &'static str,
            sub_area: &'static str,
            lat: f64,
            lng: f64,
            priority: i64,
            source: &'static str,
            aliases: &'static str,
            district_search: &'static str,
        }

        let rows = [
            FixtureRow {
                id: "osm-jl-kemanggisan",
                name: "Jalan Kemanggisan Utama",
                norm_name: "jalan kemanggisan utama",
                category: "street",
                district: "West Jakarta",
                sub_area: "Palmerah",
                lat: -6.1912,
                lng: 106.7918,
                priority: 40,
                source: "osm",
                aliases: "jalan jl jln",
                district_search: "west jakarta jakarta barat jakbar",
            },
            FixtureRow {
                id: "osm-gg-kancil",
                name: "Gang Kancil",
                norm_name: "gang kancil",
                category: "alley",
                district: "Central Jakarta",
                sub_area: "Menteng",
                lat: -6.1995,
                lng: 106.8321,
                priority: 26,
                source: "osm",
                aliases: "gang gg",
                district_search: "central jakarta jakarta pusat jakpus",
            },
            FixtureRow {
                id: "ov-kopi-test",
                name: "Kopi Aroma Senopati",
                norm_name: "kopi aroma senopati",
                category: "poi",
                district: "South Jakarta",
                sub_area: "Kebayoran Baru",
                lat: -6.2305,
                lng: 106.8112,
                priority: 50,
                source: "overture",
                aliases: "cafe kafe kopi coffee",
                district_search: "south jakarta jakarta selatan jaksel",
            },
            FixtureRow {
                id: "osm-sman49-dup",
                name: "SMAN 49",
                norm_name: "sman 49",
                category: "poi",
                district: "South Jakarta",
                sub_area: "Jagakarsa",
                lat: -6.3247,
                lng: 106.8198,
                priority: 62,
                source: "osm",
                aliases: "sman sma negeri sekolah",
                district_search: "south jakarta jakarta selatan jaksel",
            },
        ];
        for row in rows {
            conn.execute(
                "INSERT INTO places (id, name, norm_name, category, district, sub_area, lat, lng, priority, source, aliases)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    row.id,
                    row.name,
                    row.norm_name,
                    row.category,
                    row.district,
                    row.sub_area,
                    row.lat,
                    row.lng,
                    row.priority,
                    row.source,
                    row.aliases
                ],
            )
            .expect("insert place");
            let rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO places_fts (rowid, norm_name, aliases, sub_area, district_search)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    rowid,
                    row.norm_name,
                    row.aliases,
                    row.sub_area.to_ascii_lowercase(),
                    row.district_search
                ],
            )
            .expect("insert fts");
        }
    }

    let layer1 = CuratedPlaceGeocoder::from_places_network_and_kecamatan(
        &base_state.places,
        &base_state.network,
        &base_state.kecamatan,
    );
    let hybrid = Arc::new(HybridPlaceGeocoder::open(layer1, &fts_path).expect("open hybrid"));
    let hybrid_app = build_app(base_state.with_geocoder(hybrid));

    let (status, _, health) = send_json(hybrid_app.clone(), Method::GET, "/api/health", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["placesSource"], "jakarta-fts5-v1");
    assert_eq!(health["placesCount"], 4);

    let (status, _, street) = send_json(
        hybrid_app.clone(),
        Method::GET,
        "/api/places/search?q=jln%20kemanggisan",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(street["source"], "jakarta-fts5-v1");
    assert_eq!(street["unsolvedNotice"], false);
    assert_eq!(street["totalCount"], 4);
    let jl_hit = street["results"]
        .as_array()
        .expect("results")
        .iter()
        .find(|p| p["id"] == "osm-jl-kemanggisan")
        .expect("expected Layer 2 osm-jl-kemanggisan");
    assert_eq!(jl_hit["category"], "street");
    assert_eq!(jl_hit["subArea"], "Palmerah");
    assert_eq!(jl_hit["source"], "osm");

    let (status, _, sman49) = send_json(
        hybrid_app.clone(),
        Method::GET,
        "/api/places/search?q=sman%2049",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sman49["results"][0]["id"], "stop-mik-b05268p");
    assert!(sman49["results"]
        .as_array()
        .expect("results")
        .iter()
        .any(|p| p["name"] == "Sbr. SMAN 49"));

    // Special-char / FTS5 injection safety over HTTP
    for raw_q in [
        "",
        "%20%20",
        "%27",
        "%22%20OR%201%3D1",
        "NEAR(a%20b)",
        "test*---",
        "(((",
        "%F0%9F%8D%9C",
    ] {
        let uri = format!("/api/places/search?q={raw_q}");
        let (status, _, body) = send_json(hybrid_app.clone(), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "failed on uri={uri}, body={body}");
        assert_eq!(body["source"], "jakarta-fts5-v1");
    }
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
            community_weather: None,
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
            community_weather: None,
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
            community_weather: None,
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
            community_weather: None,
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

async fn send_json_with_headers(
    app: axum::Router,
    method: Method,
    uri: &str,
    body: Option<String>,
    extra_headers: &[(&str, &str)],
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    for &(name, value) in extra_headers {
        builder = builder.header(name, value);
    }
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

#[tokio::test]
async fn weather_votes_validation_upsert_withdraw_quorum_and_cache_invalidation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (state, _) = test_state(&dir.path().join("votes.db"), None);
    let app = build_app(state.clone());

    // 1. Reject Bogor / unknown / island / short token
    for (payload, expected_status, expected_code) in [
        (
            json!({
                "kecamatanId": "bogor-cibinong",
                "accurate": false,
                "reportedCondition": "heavy_rain",
                "voterToken": "token-alpha-000001"
            }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "outOfJakarta",
        ),
        (
            json!({
                "kecamatanId": "seribu-utara",
                "accurate": false,
                "reportedCondition": "dry",
                "voterToken": "token-alpha-000001"
            }),
            StatusCode::UNPROCESSABLE_ENTITY,
            "outOfJakarta",
        ),
        (
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "dry",
                "voterToken": "short"
            }),
            StatusCode::BAD_REQUEST,
            "invalidVoterToken",
        ),
        (
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "voterToken": "token-alpha-000001"
            }),
            StatusCode::BAD_REQUEST,
            "missingReportedCondition",
        ),
    ] {
        let (status, _, body) = send_json(
            app.clone(),
            Method::POST,
            "/api/weather-votes",
            Some(payload.to_string()),
        )
        .await;
        assert_eq!(status, expected_status, "payload={payload}");
        assert_eq!(body["code"], expected_code);
    }

    // 2. Vote 1 & re-vote upsert replaces instead of stacking (quorum NOT met at 1 or 2)
    let (status, _, v1) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "dry",
                "predictedCondition": "Cloudy",
                "voterToken": "token-voter-000001"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v1["saved"], true);
    assert_eq!(v1["kecamatanName"], "Jagakarsa");
    assert_eq!(v1["consensus"]["totalVotes"], 1);
    assert_eq!(v1["consensus"]["quorumMet"], false);

    let (status, _, v1_upsert) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "heavy_rain",
                "voterToken": "token-voter-000001"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v1_upsert["consensus"]["totalVotes"], 1);
    assert_eq!(v1_upsert["consensus"]["counts"]["dry"], 0);
    assert_eq!(v1_upsert["consensus"]["counts"]["heavyRain"], 1);

    let (_, _, v2) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "heavy_rain",
                "voterToken": "token-voter-000002"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(v2["consensus"]["totalVotes"], 2);
    assert_eq!(v2["consensus"]["quorumMet"], false);

    // Populate /api/context cache with 2 votes first, then verify 3rd vote invalidates immediately!
    let (status, _, ctx_before) = send_json(app.clone(), Method::GET, "/api/context", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        ctx_before["communityWeather"]["jaksel-jagakarsa"]["totalVotes"],
        2
    );
    assert_eq!(
        ctx_before["communityWeather"]["jaksel-jagakarsa"]["quorumMet"],
        false
    );
    assert!(state.weather_votes.snapshot_is_cached());

    // 3rd agreeing vote reaches quorum (3/3 = 100%) and invalidates the 45s cache immediately
    let (status, _, v3) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "heavy_rain",
                "voterToken": "token-voter-000003"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v3["consensus"]["totalVotes"], 3);
    assert_eq!(v3["consensus"]["quorumMet"], true);
    assert_eq!(v3["consensus"]["overrideApplied"], true);
    assert!(!state.weather_votes.snapshot_is_cached());

    let (status, _, ctx_after) = send_json(app.clone(), Method::GET, "/api/context", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        ctx_after["communityWeather"]["jaksel-jagakarsa"]["quorumMet"],
        true
    );

    // 4th + 5th disagreeing votes (3/5 = 60% still meets quorum; 6th disagreeing = 3/6 = 50% breaks quorum)
    let (_, _, v4) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "dry",
                "voterToken": "token-voter-000004"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(v4["consensus"]["quorumMet"], true);

    let (_, _, v5) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "light_rain",
                "voterToken": "token-voter-000005"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(v5["consensus"]["totalVotes"], 5);
    assert_eq!(v5["consensus"]["quorumMet"], true);

    let (_, _, v6) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "accurate": false,
                "reportedCondition": "dry",
                "voterToken": "token-voter-000006"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(v6["consensus"]["totalVotes"], 6);
    assert_eq!(v6["consensus"]["quorumMet"], false);

    // Withdraw (Undo) removes voter-000006 -> back to 3/5 = 60% quorum, omits vote fields
    let (status, _, vw) = send_json(
        app,
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-jagakarsa",
                "voterToken": "token-voter-000006",
                "withdraw": true
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(vw["saved"], false);
    assert!(vw.get("accurate").is_none());
    assert!(vw.get("reportedCondition").is_none());
    assert!(vw.get("expiresAt").is_none());
    assert_eq!(vw["consensus"]["totalVotes"], 5);
    assert_eq!(vw["consensus"]["quorumMet"], true);
}

#[tokio::test]
async fn weather_votes_rate_limits_voter_districts_and_ip() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (state, _) = test_state(&dir.path().join("limits.db"), None);
    let app = build_app(state);

    // 1. Distinct district cap: 4th distinct kecamatan for same voter -> 429 tooManyDistricts
    for kec in ["jaksel-jagakarsa", "jaksel-cilandak", "jaksel-tebet"] {
        let (status, _, _) = send_json(
            app.clone(),
            Method::POST,
            "/api/weather-votes",
            Some(
                json!({
                    "kecamatanId": kec,
                    "accurate": false,
                    "reportedCondition": "light_rain",
                    "voterToken": "rate-limit-voter-01"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, _, err_dist) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jakpus-menteng",
                "accurate": false,
                "reportedCondition": "light_rain",
                "voterToken": "rate-limit-voter-01"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(err_dist["code"], "tooManyDistricts");

    // 2. Per-voter total cap: 3 more votes on already-used district reach 6 total; 7th -> 429
    for _ in 0..3 {
        let (status, _, _) = send_json(
            app.clone(),
            Method::POST,
            "/api/weather-votes",
            Some(
                json!({
                    "kecamatanId": "jaksel-tebet",
                    "accurate": false,
                    "reportedCondition": "dry",
                    "voterToken": "rate-limit-voter-01"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, _, err_voter) = send_json(
        app.clone(),
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jaksel-tebet",
                "accurate": false,
                "reportedCondition": "heavy_rain",
                "voterToken": "rate-limit-voter-01"
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(err_voter["code"], "rateLimitExceeded");

    // 3. Per-IP cap: 20 votes from distinct tokens sharing x-forwarded-for succeed; 21st -> 429
    for i in 0..20 {
        let (status, _, _) = send_json_with_headers(
            app.clone(),
            Method::POST,
            "/api/weather-votes",
            Some(
                json!({
                    "kecamatanId": "jakpus-kemayoran",
                    "accurate": false,
                    "reportedCondition": "dry",
                    "voterToken": format!("ip-cap-voter-{i:06}")
                })
                .to_string(),
            ),
            &[("x-forwarded-for", "203.0.113.42, 10.0.0.1")],
        )
        .await;
        assert_eq!(status, StatusCode::OK, "ip request {i}");
    }
    let (status, _, err_ip) = send_json_with_headers(
        app,
        Method::POST,
        "/api/weather-votes",
        Some(
            json!({
                "kecamatanId": "jakpus-kemayoran",
                "accurate": false,
                "reportedCondition": "dry",
                "voterToken": "ip-cap-voter-000099"
            })
            .to_string(),
        ),
        &[("x-forwarded-for", "203.0.113.42")],
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(err_ip["code"], "rateLimitExceeded");
}

#[tokio::test]
async fn route_weather_overrides_precedence_departure_immunity_and_dry_keeps_floods() {
    use dipjkt_backend::models::{
        FloodSeverity, FloodZone, JakartaRegionId, LiveContext, LiveContextSource, RegionWeather,
        WeatherAlert, WeatherAlertSeverity, WEATHER_VOTE_TTL_MS,
    };
    use dipjkt_backend::router::{iso_utc_from_unix_ms, now_unix_ms};
    use std::collections::BTreeMap;

    let dir = tempfile::tempdir().expect("tempdir");
    let (state, places) = test_state(&dir.path().join("override_route.db"), None);
    let ancol = place_endpoint(&places, "place-ancol");

    // Seed dry BMKG regions + dry Jagakarsa + active flood zone + active storm alert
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
                humidity_pct: Some(70.0),
                is_raining: false,
                is_heavy_rain: false,
                observed_at: Some("2027-01-02 16:00:00".to_string()),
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
            condition: "Light Rain".to_string(),
            weather_code: Some(61),
            temp_c: Some(27.0),
            humidity_pct: Some(88.0),
            is_raining: true,
            is_heavy_rain: false,
            observed_at: Some("2027-01-02 16:00:00".to_string()),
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
            fetched_at: Some("2027-01-02T09:00:00Z".to_string()),
            weather: None,
            floods: None,
            regions: Some(regions),
            kecamatan_weather: Some(kec_weather),
            community_weather: None,
            alerts: Some(vec![WeatherAlert {
                id: "cap-jgk".to_string(),
                title: "Storm".to_string(),
                severity: WeatherAlertSeverity::Moderate,
                event: "Hujan Lebat".to_string(),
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
    let now_ms = now_unix_ms();
    let voted_at = iso_utc_from_unix_ms(now_ms - 60_000);
    let expires_at = iso_utc_from_unix_ms(now_ms + WEATHER_VOTE_TTL_MS);

    // 1. Validate > 5 weatherOverrides -> 400; non-DKI -> 422
    let mut six_overrides = serde_json::Map::new();
    for id in [
        "jaksel-jagakarsa",
        "jaksel-cilandak",
        "jaksel-tebet",
        "jakpus-menteng",
        "jakpus-gambir",
        "jakpus-kemayoran",
    ] {
        six_overrides.insert(
            id.to_string(),
            json!({
                "kecamatanId": id,
                "condition": "dry",
                "source": "user_vote",
                "votedAt": voted_at,
                "expiresAt": expires_at
            }),
        );
    }
    let (status, _, err_six) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(
            json!({
                "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
                "destination": ancol,
                "preferences": default_prefs(),
                "conditions": [],
                "weatherOverrides": six_overrides
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err_six["code"], "tooManyWeatherOverrides");

    // 2. Submit 3 agreeing votes for heavy_rain in Jagakarsa -> community_quorum auto-injects on live hour
    for i in 1..=3 {
        let (st, _, _) = send_json(
            app.clone(),
            Method::POST,
            "/api/weather-votes",
            Some(
                json!({
                    "kecamatanId": "jaksel-jagakarsa",
                    "accurate": false,
                    "reportedCondition": "heavy_rain",
                    "voterToken": format!("quorum-voter-0000{i}")
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Wait: remove CAP alert expectation for pure rain label test by checking a route without BMKG alert override first
    let (status, _, quorum_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(
            json!({
                "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
                "destination": ancol,
                "preferences": default_prefs(),
                "conditions": []
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let q_car = quorum_body["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("car option");
    assert_eq!(
        q_car["legs"][0]["dipml"]["weatherSource"],
        "community_quorum"
    );
    assert_eq!(q_car["legs"][0]["dipml"]["legHeavyRain"], true);
    assert!(q_car["legs"][0]["dipml"]["notes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n.as_str().is_some_and(|s| s.contains("Community"))));

    // 3. Custom departureHour ignores community_quorum & user_vote (falls back to BMKG!)
    let (status, _, future_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(
            json!({
                "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
                "destination": ancol,
                "preferences": default_prefs(),
                "conditions": [],
                "departureHour": 10,
                "weatherOverrides": {
                    "jaksel-jagakarsa": {
                        "kecamatanId": "jaksel-jagakarsa",
                        "condition": "dry",
                        "source": "user_vote",
                        "votedAt": voted_at,
                        "expiresAt": expires_at
                    }
                }
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let f_car = future_body["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("car option");
    assert_eq!(f_car["legs"][0]["dipml"]["weatherSource"], "bmkg");
    assert_eq!(f_car["legs"][0]["dipml"]["legRaining"], true);
    assert_eq!(f_car["legs"][0]["dipml"]["legHeavyRain"], false);

    // 4. user_vote: "dry" beats community_quorum heavy_rain AND NEVER clears floodZones or BMKG stormAlert!
    let flood = FloodZone {
        id: "f-jgk".to_string(),
        name: "Jagakarsa Flood".to_string(),
        severity: FloodSeverity::Moderate,
        lat: -6.32474,
        lng: 106.81981,
        radius_km: 1.0,
        polygon: None,
    };
    let (status, _, dry_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(
            json!({
                "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
                "destination": ancol,
                "preferences": default_prefs(),
                "conditions": [],
                "useLiveContext": false,
                "floodZones": [flood],
                "weatherOverrides": {
                    "jaksel-jagakarsa": {
                        "kecamatanId": "jaksel-jagakarsa",
                        "condition": "dry",
                        "source": "user_vote",
                        "votedAt": voted_at,
                        "expiresAt": expires_at
                    }
                },
                "alerts": [{
                    "id": "cap-jgk",
                    "title": "Storm",
                    "severity": "moderate",
                    "event": "Hujan Lebat",
                    "kecamatan": ["JAGAKARSA"],
                    "expiresAt": null
                }]
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let d_car = dry_body["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("car option");
    assert_eq!(d_car["legs"][0]["dipml"]["weatherSource"], "user_vote");
    assert_eq!(d_car["legs"][0]["dipml"]["legRaining"], false);
    assert_eq!(d_car["legs"][0]["dipml"]["floodSeverity"], "moderate");
    assert_eq!(
        d_car["legs"][0]["dipml"]["stormAlert"],
        "Hujan Lebat (JAGAKARSA)"
    );

    // 5. Explicit user_vote heavy_rain with useLiveContext=false sets source-aware "Rain (you)" label (never BMKG!)
    let (status, _, you_rain_body) = send_json(
        app.clone(),
        Method::POST,
        "/api/route",
        Some(
            json!({
                "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
                "destination": ancol,
                "preferences": default_prefs(),
                "conditions": [],
                "useLiveContext": false,
                "weatherOverrides": {
                    "jaksel-jagakarsa": {
                        "kecamatanId": "jaksel-jagakarsa",
                        "condition": "heavy_rain",
                        "source": "user_vote",
                        "votedAt": voted_at,
                        "expiresAt": expires_at
                    }
                }
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let y_car = you_rain_body["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "route-ojol-car-direct")
        .expect("car option");
    assert_eq!(y_car["legs"][0]["dipml"]["weatherSource"], "user_vote");
    assert_eq!(y_car["dipml"]["rainSource"], "user_vote");
    assert_eq!(y_car["dipml"]["liveWeatherUsed"], false);
    assert!(
        y_car["dipml"]["highlights"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h.as_str().is_some_and(|s| s.contains("Rain (you)"))),
        "expected Rain (you) highlight: {:?}",
        y_car["dipml"]["highlights"]
    );
    assert!(
        !y_car["dipml"]["highlights"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h.as_str().is_some_and(|s| s.contains("BMKG"))),
        "user_vote must not be mislabeled BMKG: {:?}",
        y_car["dipml"]["highlights"]
    );

    // Short trip inside Jagakarsa guarantees route-ojol-moto-direct is returned alongside car/transit
    let (status, _, short_moto_body) = send_json(
        app,
        Method::POST,
        "/api/route",
        Some(
            json!({
                "origin": { "label": "SMAN 49", "coord": [106.81981, -6.32474] },
                "destination": { "label": "Cilandak", "coord": [106.8090, -6.2920] },
                "preferences": default_prefs(),
                "conditions": [],
                "useLiveContext": false,
                "weatherOverrides": {
                    "jaksel-jagakarsa": {
                        "kecamatanId": "jaksel-jagakarsa",
                        "condition": "heavy_rain",
                        "source": "user_vote",
                        "votedAt": voted_at,
                        "expiresAt": expires_at
                    }
                }
            })
            .to_string(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let y_moto = short_moto_body["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| {
            r["legs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|l| l["mode"] == "ojol_moto")
        })
        .expect("short trip includes an ojol_moto option");
    assert_eq!(y_moto["legs"][0]["dipml"]["weatherSource"], "user_vote");
    let cc = y_moto["violations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["rule"] == "conditionConflict")
        .expect("conditionConflict violation");
    assert!(
        cc["summary"]["en"].as_str().unwrap().contains("Rain (you)"),
        "unexpected en violation: {}",
        cc["summary"]["en"]
    );
    assert!(
        cc["summary"]["id"]
            .as_str()
            .unwrap()
            .contains("Hujan (kamu)"),
        "unexpected id violation: {}",
        cc["summary"]["id"]
    );
    assert!(
        !cc["summary"]["en"].as_str().unwrap().contains("BMKG"),
        "user_vote must not be mislabeled BMKG: {}",
        cc["summary"]["en"]
    );
}
