# DipJKT Rust Backend

Single-binary Axum + SQLite API and routing engine for DipJKT. It loads the shared canonical JSON files from `data/` (`transit_network.json`, `places.json`), validates them at startup, serves the REST API under `/api/*`, stores mistake reports in SQLite, and can optionally serve the built React PWA from `dist/`.

## Run locally

From the repository root (`d:\Project\DipJKT`):

```powershell
cargo run --manifest-path backend/Cargo.toml
```

Or using the npm helper scripts:

```powershell
npm run backend:dev
npm run backend:test
npm run backend:build
```

To build and serve the frontend + API from one server:

```powershell
npm run build
$env:STATIC_DIR = "dist"
cargo run --release --manifest-path backend/Cargo.toml
```

## Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind host (`::1`, `0.0.0.0`, etc.). |
| `PORT` | `8080` | Bind port (`0`–`65535`). |
| `DATA_DIR` | auto (`./data` or `../data`) | Folder containing `transit_network.json` and `places.json`. |
| `DB_PATH` | `./dipjkt.db` | SQLite file path (WAL mode, auto-migrated on startup). |
| `STATIC_DIR` | auto `../dist` if `../dist/index.html` exists | Optional frontend build folder for static assets + SPA fallback. Set to empty string to disable. |
| `ALLOWED_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173` | Comma-separated CORS origins. |

## Endpoints

- `GET /api/health` — engine ID (`rust-axum-v1`), version, network/place/report counts, current Jakarta hour (WIB).
- `GET /api/network` — canonical transit network payload (`Cache-Control: public, max-age=300`).
- `GET /api/places` — canonical places, featured IDs, and quick trips (`Cache-Control: public, max-age=300`).
- `GET /api/places/search?q=&limit=` — curated starter search (`limit` clamped to `1..=20`, default `8`, `unsolvedNotice: true`).
- `POST /api/route` — computes ranked transit/ojol routes (`400` malformed/NaN, `422` out of Core DKI Jakarta, `413` >64 KiB).
- `POST /api/reports` — validates and saves a mistake report in SQLite (`201 Created`). Note trimmed to <=1000 chars.
- `GET /api/reports/count` — total saved mistake reports.
- `GET /api/reports?limit=` — newest-first saved mistake reports (`limit` clamped to `1..=100`, default `20`).
- Any unknown `/api/*` route returns JSON `404` (never HTML fallback).

## Test and check

From `d:\Project\DipJKT\backend`:

```powershell
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build
```
