# DipJKT Rust Backend (`backend/`)

Single-binary **Axum** API and routing engine written in **100% Rust**. It loads the shared canonical datasets from `data/` (`transit_network.json`, `dipml_traffic.json`, `places.json`, `jakarta_kecamatan.json`), optionally opens the read-only SQLite FTS5 place search DB (`PLACES_DB_PATH`, release `places-db-v1`), enriches routes with cached live Jakarta *kecamatan* weather/alerts/floods plus per-request local `user_vote` weather overrides, stores mistake reports in **SQLite** (local) or **Turso** (cloud HTTP Pipeline), and optionally serves the built React PWA from `dist/`.

## Layout

| File | Responsibility |
| :--- | :--- |
| `src/main.rs` | Loads `AppConfig`, builds `AppState::from_config_async`, logs storage mode (warns on `/tmp` ephemeral SQLite), binds TCP server with graceful shutdown. |
| `src/lib.rs` | Wires `AppState`, `HybridPlaceGeocoder::open_or_fallback` (`PLACES_DB_PATH`), `/api/*` sub-router with scoped CORS, global HTTP security headers, `REPORTS_ADMIN_TOKEN`, bounded per-IP rate limiters, 64 KiB body limit, JS worker MIME fix, and PWA cache headers (`no-cache` app shell vs `immutable` `/assets/*` & `/workbox-*`). |
| `src/config.rs` | Environment variable parsing & validation (incl. `REPORTS_ADMIN_TOKEN` and partial Turso var guard). |
| `src/routes.rs` | HTTP handlers for `/api/*`, admin-locked `GET /api/reports`, rate-limited `POST /api/reports` (`>=5`-char trimmed note) and `GET /api/context`, and non-blocking cached live-context enrichment for `POST /api/route` (local `user_vote` `weatherOverrides` supported). |
| `src/router.rs` | Core multimodal routing graph, condition-over-preference priority scoring, live-rain GoCar/GrabCar preference, source-aware rain labels, fallback ladder, and path-weather/flood matching. |
| `src/dipml.rs` | DipML Path B loader & evaluator (8 periods, normalized 7×24 curves, spatial grid, ganjil-genap/CFD flags, `user_vote` `weatherOverrides` precedence, decoupled `floodZones`). |
| `src/live_context.rs` | Concurrent 44-kecamatan BMKG ADM4 fetcher, pure-Rust BMKG CAP XML nowcast alert parser (strict DKI-only allowlist + `lat,lon → [lng,lat]`), PetaBencana TopoJSON flood fetcher (`24h` freshness filter), 15-min TTL cache with 60s `refresh=true` cooldown and bounded redirects/body caps. |
| `src/places.rs` | Layer 1 (`CuratedPlaceGeocoder`, `curated-layer1-v2`: **6,308** indexed entries — `54` curated + `6,212` deduplicated stop clusters from `6,807` stops + `42` mainland *kecamatan*, `norm` + `canon` tokens only with `push_single_synonyms` removed, `isPureDistrict` single-kota protection, bidirectional EN/ID abbreviations, district aliases, Damerau-Levenshtein OSA, `* 2` / `18,10,8` scoring, query length/token cap) + Layer 2 (`HybridPlaceGeocoder`, `jakarta-fts5-v1`: read-only SQLite FTS5 `SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only=ON`, 64 MB mmap, sanitized `bm25` CTE top-120 merge deduped at `~100m`, graceful fallback when DB missing/invalid). |
| `src/geo.rs` | Haversine, segment/polygon intersection, Jakarta bounds, and tiered `estimate_ojol_car` / binary `estimate_walk_minutes` rain helpers. |
| `src/db.rs` | `ReportStore` supporting local SQLite (`rusqlite` WAL) and Turso Hrana v2 `/v2/pipeline` (TLS-enforced except localhost) for `reports`. |
| `src/data.rs` / `src/models.rs` / `src/error.rs` | Dataset loaders/validators, camelCase serde wire structs, structured JSON errors (incl. `401`, `403`, and `429 Too Many Requests`). |
| `tests/api_tests.rs` | End-to-end Axum router tests (incl. hybrid FTS5 fixture DB + injection safety, mock Turso `/v2/pipeline`, admin-gated `GET /api/reports`, `POST /api/reports` validation & `429` limits, security headers, scoped CORS, `user_vote` `weatherOverrides`, live rain GoCar preference, Bogor alert rejection, and `POST /api/weather-votes` returning `404`). |

## Run locally

From the repository root (`d:\Project\DipJKT`):

```powershell
npm run backend:dev    # or: cargo run --manifest-path backend/Cargo.toml
```

Serve frontend + API together from one binary:

```powershell
npm run build
$env:STATIC_DIR = "dist"
cargo run --release --manifest-path backend/Cargo.toml
```

Production container builds on Vercel via [../Dockerfile.vercel](../Dockerfile.vercel) (4-stage `node:22-alpine` → `rust:1-bookworm` → `debian:bookworm-slim AS places` fetching + SHA-256-verifying `places-db-v1/jakarta_places.db.gz` → non-root slim `debian:bookworm-slim` runtime with `curl` excluded; `HOST=0.0.0.0`, `PORT=80`, `DATA_DIR=/app/data`, `PLACES_DB_PATH=/app/data/jakarta_places.db`, `STATIC_DIR=/app/dist`, `DB_PATH=/tmp/dipjkt.db`, `ALLOWED_ORIGINS=https://dipjkt.vercel.app`).

## Environment variables

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind host (`::1`, `0.0.0.0`, etc.). |
| `PORT` | `8080` | Bind port (`0`–`65535`). |
| `DATA_DIR` | auto (`./data` or `../data`) | Folder containing `transit_network.json`, `dipml_traffic.json`, `places.json`, and `jakarta_kecamatan.json`. |
| `PLACES_DB_PATH` | `{DATA_DIR}/jakarta_places.db` | Optional read-only SQLite FTS5 Layer 2 index (`jakarta-fts5-v1`, **200,688** rows). Missing/corrupt file falls back cleanly to Layer 1 (`curated-layer1-v2`). Set to `/app/data/jakarta_places.db` in Docker. |
| `REPORTS_ADMIN_TOKEN` | unset | Optional Bearer secret protecting `GET /api/reports`. When unset, the inbox fails closed with `403 Forbidden`. |
| `DB_PATH` | `./dipjkt.db` | Local SQLite file path (WAL mode, auto-migrated). Used when Turso vars are unset. |
| `TURSO_DATABASE_URL` | unset | Optional cloud libSQL/Turso URL (`libsql://...` or `https://...`; plaintext `http://` allowed only for localhost). Must be paired with `TURSO_AUTH_TOKEN`. |
| `TURSO_AUTH_TOKEN` | unset | Turso auth token. Setting only one of the two Turso vars fails startup cleanly. |
| `STATIC_DIR` | auto `../dist` if `../dist/index.html` exists | Optional frontend build folder for static assets + SPA fallback. Empty string disables. |
| `ALLOWED_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173` | Comma-separated CORS origins scoped to `/api/*` (`https://dipjkt.vercel.app` in Docker). |

## Endpoints

- `GET /api/health` — engine ID, version, stop/line/place/report counts, current Jakarta hour (WIB), plus optional `placesSource` (`jakarta-fts5-v1` or `curated-layer1-v2`) and `placesCount` (`200688` when Layer 2 loaded).
- `GET /api/network` — canonical transit network payload (`Cache-Control: public, max-age=300`).
- `GET /api/places` — canonical places, featured IDs, and quick trips (`Cache-Control: public, max-age=300`).
- `GET /api/places/search?q=&limit=` — hybrid Layer 1 + read-only FTS5 search executed via `spawn_blocking` (`limit` clamped `1..=20`, default `10`). Emits `subArea`/`source` on Layer 2 hits and `totalCount` when `jakarta-fts5-v1` is active (`unsolvedNotice: false`); falls back to `curated-layer1-v2` (`unsolvedNotice: true`, `totalCount` omitted) if `PLACES_DB_PATH` is absent. Final QA 57-query benchmark (**57/57** Rust↔TS parity): Hybrid Cold `P50 12.34 ms / P95 22.40 ms`, Warm `P50 12.84 ms / P95 21.27 ms`; Layer 1 fallback `P50 9.13 ms / P95 14.99 ms`.
- `GET /api/context?refresh=` — cached 44-kecamatan BMKG weather, DKI-only CAP storm alerts, and fresh (`<=24h`) PetaBencana flood zones (`refresh=true` obeys a shared 60s cooldown; rate-limited `429` at `30/10m` per hashed edge IP).
- `POST /api/route` — computes ranked transit/*ojol* routes with DipML, optional per-request local `weatherOverrides` (max 5 mainland `user_vote` entries), and non-blocking cached weather/flood enrichment (`400` malformed/NaN/>5 overrides, `422` out of Core DKI Jakarta, `413` >64 KiB).
- `POST /api/reports` — validates and saves a mistake report (`201 Created`; trimmed note `5..=1000` chars, rate-limited `429` at `5/10m` per hashed edge IP).
- `GET /api/reports/count` — public total count of saved mistake reports.
- `GET /api/reports?limit=` — admin-only newest-first saved mistake reports (`Authorization: Bearer <REPORTS_ADMIN_TOKEN>`; fails closed with `403` if unset, `401` on missing/wrong token; `limit` clamped `1..=100`, default `20`).
- Any unknown `/api/*` route (incl. removed `POST /api/weather-votes`) returns JSON `404` (never HTML fallback).

## Security & Cache-Control Headers

- **Security headers (all responses):** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: geolocation=(self), camera=(), microphone=()`, and a scoped `Content-Security-Policy`.
- **Scoped CORS:** Applied to `/api/*` only (not static SPA files).
- **App shell (never stale on phones):** `/`, `/index.html`, `/sw.js`, `/registerSW.js`, `/manifest.webmanifest` → `no-cache, no-store, must-revalidate`.
- **Content-hashed bundles:** `/assets/*`, `/workbox-*` → `public, max-age=31536000, immutable`.

## Test and check

From `d:\Project\DipJKT\backend`:

```powershell
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build
```

Keep routing, scoring, DipML, and flood-freshness logic in sync with the TypeScript mirror in [../src/README.md](../src/README.md).
