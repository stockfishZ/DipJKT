# DipJKT Rust Backend (`backend/`)

Single-binary **Axum** API and routing engine written in **100% Rust**. It loads the shared canonical datasets from `data/` (`transit_network.json`, `dipml_traffic.json`, `places.json`), validates them at startup, enriches routes with cached live Jakarta weather/alerts/floods, stores mistake reports in **SQLite** (local) or **Turso** (cloud HTTP Pipeline), and optionally serves the built React PWA from `dist/`.

## Layout

| File | Responsibility |
| :--- | :--- |
| `src/main.rs` | Loads `AppConfig`, builds `AppState::from_config_async`, logs storage mode (warns on `/tmp` ephemeral SQLite), binds TCP server with graceful shutdown. |
| `src/lib.rs` | Wires `AppState`, Axum routes, CORS, 64 KiB body limit, JS worker MIME fix, and PWA cache headers (`no-cache` app shell vs `immutable` `/assets/*` & `/workbox-*`). |
| `src/config.rs` | Environment variable parsing & validation (including partial Turso var guard). |
| `src/routes.rs` | HTTP handlers for `/api/*`, query clamping, and non-blocking cached live-context enrichment for `POST /api/route`. |
| `src/router.rs` | Core multimodal routing graph, condition-over-preference priority scoring, fallback ladder, and path-weather/flood matching. |
| `src/dipml.rs` | DipML Path B loader & evaluator (8 periods, normalized 7×24 curves, spatial grid, ganjil-genap/CFD flags, rain/flood modifiers). |
| `src/live_context.rs` | Concurrent 5-region BMKG ADM4 fetcher, pure-Rust BMKG CAP XML nowcast alert parser (DKI filter + `lat,lon → [lng,lat]`), PetaBencana TopoJSON flood fetcher (`24h` freshness filter), 15-min TTL cache. |
| `src/places.rs` | Curated landmark + 6,807 stop/halte search implementation (`unsolvedNotice: true`). |
| `src/geo.rs` | Haversine, segment/polygon intersection, and Jakarta bounds helpers. |
| `src/db.rs` | `ReportStore` supporting local SQLite (`rusqlite` WAL) and Turso Hrana v2 `/v2/pipeline` (via `reqwest`, zero extra crates). |
| `src/data.rs` / `src/models.rs` / `src/error.rs` | Dataset loaders/validators, camelCase serde wire structs, structured JSON errors. |
| `tests/api_tests.rs` | End-to-end Axum router tests (incl. mock Turso `/v2/pipeline`, DipML, live context, report validation, error codes). |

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

Production container builds on Vercel via [../Dockerfile.vercel](../Dockerfile.vercel) (multi-stage `node:22-alpine` → `rust:1-bookworm` → `debian:bookworm-slim`, `HOST=0.0.0.0`, `PORT=80`, `DATA_DIR=/app/data`, `STATIC_DIR=/app/dist`, `DB_PATH=/tmp/dipjkt.db`, `ALLOWED_ORIGINS=*`).

## Environment variables

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind host (`::1`, `0.0.0.0`, etc.). |
| `PORT` | `8080` | Bind port (`0`–`65535`). |
| `DATA_DIR` | auto (`./data` or `../data`) | Folder containing `transit_network.json`, `dipml_traffic.json`, and `places.json`. |
| `DB_PATH` | `./dipjkt.db` | Local SQLite file path (WAL mode, auto-migrated). Used when Turso vars are unset. |
| `TURSO_DATABASE_URL` | unset | Cloud libSQL/Turso URL (`libsql://...` or `https://...`). Must be paired with `TURSO_AUTH_TOKEN`. |
| `TURSO_AUTH_TOKEN` | unset | Turso auth token. Setting only one of the two Turso vars fails startup cleanly. |
| `STATIC_DIR` | auto `../dist` if `../dist/index.html` exists | Optional frontend build folder for static assets + SPA fallback. Empty string disables. |
| `ALLOWED_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173` | Comma-separated CORS origins (or `*`). |

## Endpoints

- `GET /api/health` — engine ID, version, stop/line/place/report counts, current Jakarta hour (WIB).
- `GET /api/network` — canonical transit network payload (`Cache-Control: public, max-age=300`).
- `GET /api/places` — canonical places, featured IDs, and quick trips (`Cache-Control: public, max-age=300`).
- `GET /api/places/search?q=&limit=` — curated landmark + stop/halte search (`limit` clamped `1..=20`, default `8`, `unsolvedNotice: true`).
- `GET /api/context?refresh=` — cached 5-region BMKG weather, DKI CAP storm alerts, and fresh (`<=24h`) PetaBencana flood zones (`refresh=true` forces re-fetch).
- `POST /api/route` — computes ranked transit/*ojol* routes with DipML + non-blocking cached weather/flood enrichment (`400` malformed/NaN, `422` out of Core DKI Jakarta, `413` >64 KiB).
- `POST /api/reports` — validates and saves a mistake report (`201 Created`; note `<=1000` chars).
- `GET /api/reports/count` — total saved mistake reports.
- `GET /api/reports?limit=` — newest-first saved mistake reports (`limit` clamped `1..=100`, default `20`).
- Any unknown `/api/*` route returns JSON `404` (never HTML fallback).

## Cache-Control Headers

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
