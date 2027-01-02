# DipJKT Agent Guide

Non-commercial Jakarta public transit (*transum*) PWA: React + MapLibre frontend paired with a 100% Rust (`Axum`) backend sharing canonical JSON in `data/`. Live primary host: `https://dipjkt.vercel.app`.

## Repo Map (Read on Demand)

- UI, MapLibre map, weather canvas, TS routing mirror, or `en`/`id` locales → [src/README.md](src/README.md)
- Rust API, routing/DipML engines, BMKG/PetaBencana fetcher, SQLite/Turso store, or env vars → [backend/README.md](backend/README.md)
- Canonical transit/traffic/place JSON schemas, provenance, or coverage stats → [data/README.md](data/README.md)
- Regenerating `data/dipml_traffic.json` or `jakarta_places.db` (`places-db-v1`) → [scripts/README.md](scripts/README.md)
- Product scope, honest limits, open items, or plain-English requirements → [PRD.md](PRD.md)
- Scripts and dependencies → [package.json](package.json), [backend/Cargo.toml](backend/Cargo.toml)

## Core Invariants

- **Core invariants & data:** Keep **Rust↔TS parity** (`src/engine/{router,dipml,geo}.ts` + `src/lib/liveContext.ts` + `src/data/places.ts` ↔ `backend/src/{router,dipml,geo,live_context,places}.rs`), including `weatherOverrides` precedence, `>=3`/`60%` vote quorum (`30m` TTL), `floodZones` decoupling from `useLiveContext: false` & `dry` votes, `24h` flood freshness, and Layer 1 search (`curated-layer1-v2`: `norm` + `canon` tokens only, `isPureDistrict` single-kota protection, 42 mainland *kecamatan*, abbreviations, Damerau-Levenshtein OSA, `* 2` / `18,10,8` scoring). Keep `data/*.json` camelCase single source of truth.
- **Layer 2 places DB asset:** Keep `jakarta_places.db` untracked (gitignored) and out of `dist/` / `sw.js`. [Dockerfile.vercel](Dockerfile.vercel) fetches and SHA-256-verifies release `places-db-v1/jakarta_places.db.gz` into `/app/data/jakarta_places.db` (`PLACES_DB_PATH`). Bump both `PLACES_DB_URL` and `PLACES_DB_SHA256` together when publishing a new release; GitHub Pages stays static Layer 1 only.
- **Single source of truth for data:** Edit canonical transit/traffic/place records in `data/*.json` (imported by Vite and loaded by Rust via `DATA_DIR`). Keep `transit_network.json` geometries unsimplified (HD road-snapped).
- **Dual deployment base path:** Keep [vite.config.ts](vite.config.ts) at default root `/` with no `process.env` or `@types/node`. [.github/workflows/pages.yml](.github/workflows/pages.yml) supplies `--base=/DipJKT/` for GitHub Pages; [Dockerfile.vercel](Dockerfile.vercel) builds `/` for Vercel. Verify both when touching asset paths, manifest URLs, or service worker config.
- **PWA auto-update & cache headers:** Keep `skipWaiting`, `clientsClaim`, and `cleanupOutdatedCaches` in [vite.config.ts](vite.config.ts), the `controllerchange` single-reload guard in `src/main.tsx`, and the `no-cache, no-store, must-revalidate` app-shell headers (`/`, `/index.html`, `/sw.js`, `/registerSW.js`, `/manifest.webmanifest`) paired with `immutable` `/assets/*` and `/workbox-*` headers in `backend/src/lib.rs`.
- **Tailwind v4 spacing:** Use `flex flex-col gap-*` for vertical spacing; avoid combining `m-0` with `space-y-*` (Tailwind v4 reset overrides `space-y`).
- **Condition-over-preference ranking:** Active trip conditions (`raining`, `heavyBags`, etc.) override softer user preferences; preserve the `PREF_PENALTY_SCALE_WITH_CONDITIONS` and `compare_routes` ordering identically in Rust and TS.
- **Data honesty & `$0` constraint:** Report exact coverage figures and label ETAs/fares as ranges. Leave live GPS, live crowd feeds, paid APIs, and raw proprietary TomTom speed tables out of the repo.
- **Data preservation:** Copy `PRD.md` to `_backups/` before any approved rewrite. Keep `_backups/`, `*.db*`, and secrets untracked (gitignored). Scope edits strictly to the requested subsystem.
- **Shell environment:** Windows PowerShell 5.1 — chain with `;` and check `$LASTEXITCODE` (no `&&`/`||`). Docker is absent locally; Vercel builds [Dockerfile.vercel](Dockerfile.vercel) remotely.

## Verification

Run only checks covering touched subsystems:

```powershell
# Frontend + dual base check
npm run typecheck; npm run build; npx vite build --base=/DipJKT/ --outDir dist-base-check; Remove-Item -Recurse -Force dist-base-check

# Backend (from backend/)
cargo fmt --check; cargo clippy --all-targets -- -D warnings; cargo test
```
