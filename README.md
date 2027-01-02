# DipJKT

Mobile-first public transit (*transum*) wayfinding PWA for **Core DKI Jakarta**, powered by a **100% Rust** (`Axum`) routing backend and a **React + MapLibre GL** frontend. Built as a non-commercial portfolio project on **$0 free-only data and hosting**.

- **Live full-stack app (recommended):** https://dipjkt.vercel.app *(Rust API + 200,688-row Jakarta FTS5 place search + 44-kecamatan BMKG weather, crowdsourced weather votes, storm alerts, PetaBencana floods)*
- **Static fallback (GitHub Pages):** https://stockfishz.github.io/DipJKT/ *(client-side Layer 1-only search & routing — no backend FTS5 DB; browser CORS limits live BMKG fetches, votes stay local-only)*

> Tip: Set `https://dipjkt.vercel.app` as the **Website** URL in the GitHub repository **About** box so visitors land on the live full-stack build.

## Key Features

- **Calm Arrival Home & Personalized Routing** — Opens onto a frosted label-free map leading into the full planner via **`Lets Dip! →`**. Combines MRT, LRT, core KRL, TransJakarta (BRT, cross-corridor, feeder), Mikrotrans (`JAK.*` loops at Rp0), walking, and branded **Gojek / Grab** (*ojol* / car) bridge legs.
- **Rules + Priority Trip Conditions** — Saved preferences (max walk, *ojol*/car comfort, budget, transfers) plus 1-tap switches (*Heavy bags*, *In a hurry*, *Avoid crowds*). Physical conditions and live/voted rain override softer preferences (e.g., choosing GoCar/GrabCar over GoRide/GrabBike on wet legs), and strict rules fall back gracefully while labeling every relaxed rule.
- **DipML Path B (Historical Traffic Patterns)** — Adjusts road ETAs across 8 time-of-day periods and 7×24 day/hour curves built from open Jakarta traffic observations, leaving rail corridors immune to road congestion.
- **Kecamatan Weather, Confirmation Votes & Floods** — Fetches **44/44** live-verified DKI Jakarta *kecamatan* BMKG forecasts (42 mainland + 2 island), strict DKI-only CAP nowcast storm warnings, and 24h-filtered PetaBencana flood zones. Riders can confirm (`Yes`) or override (`Dry`, `Light rain`, `Heavy rain`, `Storm`) straight inside the glass weather card (`30 min` TTL, instant local re-rank while staying pinned on Route Steps with an inline notice; `>=3` agreeing voters / `>=60%` quorum overrides BMKG for others).
- **Jakarta-Wide 2-Layer Place Search** — Instant Layer 1 (`curated-layer1-v2`: **6,308** indexed entries — **54** curated + **6,212** deduplicated stop clusters from **6,807** stops + **42** mainland *kecamatan*; **57/57** Rust↔TS parity) paired with a server-side read-only SQLite FTS5 index (`jakarta-fts5-v1`: **200,688** OSM + Overture streets, *gang*, *kelurahan*, malls, campuses, offices, and POIs; `0 MB` in the browser PWA). Handles Indonesian/EN abbreviations (`jln`/`jalan`, `gg`/`gang`, `sman`/`sma negeri`, `jaksel`), single-kota `isPureDistrict` protection, typo transpositions, keyboard combobox navigation, and `Sbr.` display expansion (`Across` / `Seberang`).
- **Installable Bilingual PWA** — English (`EN`) and Bahasa Indonesia (`ID`, `484/484` keys), light/dark map themes, offline fallback routing, and auto-updating service worker (`19` unique precache entries).

## Architecture at a Glance

```text
React 19 + Vite + Tailwind v4 + MapLibre GL  ──►  Rust Axum API (single binary)
  (offline Layer 1 fallback engine)                ├── In-memory routing + DipML engine
                                                   ├── Read-only FTS5 places DB (200,688 DKI rows)
                                                   ├── BMKG 44-kecamatan + CAP + PetaBencana cache
                                                   └── Mistake reports & weather votes: SQLite / Turso
```

Single-container production deploys to **Vercel** (`sin1` Singapore) via [Dockerfile.vercel](Dockerfile.vercel). Static-only fallback deploys via [.github/workflows/pages.yml](.github/workflows/pages.yml).

## Project Map

| Path | What lives here |
| :--- | :--- |
| [src/README.md](src/README.md) | React PWA frontend, MapLibre map, planner UI, weather canvas, TS mirror engine, EN/ID locales |
| [backend/README.md](backend/README.md) | 100% Rust Axum server, routing/DipML engines, live context fetcher, SQLite/Turso store, API docs |
| [data/README.md](data/README.md) | Shared canonical JSON datasets (`transit_network.json`, `dipml_traffic.json`, `places.json`, `jakarta_kecamatan.json`) |
| [scripts/README.md](scripts/README.md) | Offline Python builders for `data/dipml_traffic.json` and `jakarta_places.db` |
| [PRD.md](PRD.md) | Product Requirements Document (v1.3, shipped scope and honest limitations) |
| [AGENTS.md](AGENTS.md) | Concise engineering invariants and pointers for coding agents |

## Quick Local Run

Prerequisites: Node.js 22+, Rust 1.x (`cargo`).

```powershell
npm ci
npm run dev           # Frontend on http://localhost:5173 (proxies /api to :8080)
npm run backend:dev   # Rust API + routing engine on http://127.0.0.1:8080
```

## Verification Commands

```powershell
npm run typecheck
npm run build
npm run backend:test
```

Full Rust lint/check commands live in [backend/README.md](backend/README.md).

## Free ($0) Data Credits

| Dataset | Role | License / Terms |
| :--- | :--- | :--- |
| [TransJakarta Static GTFS](https://gtfs.transjakarta.co.id/files/file_gtfs.zip) | 193 road routes (`tj` + `mikrotrans`) and stops | CC BY 4.0 |
| OpenStreetMap / [OpenFreeMap](https://openfreemap.org/) / Valhalla & OSRM | Basemap tiles, rail geometries, road snapping, and **62,633** OSM + **4,428** merged search rows (`java-270101.osm.pbf`) | ODbL 1.0 |
| [Overture Maps Places](https://overturemaps.org/) (`2026-12-16.0`) | **133,627** Overture + **4,428** merged Jakarta POIs/offices/malls/landmarks in `places-db-v1` | CC0 / CDLA-Permissive-2.0 |
| [Zenodo v2 Jakarta Traffic](https://doi.org/10.5281/zenodo.19211072) (Firman Hadi et al., 2025–2026) | Historical speed/delay averages per road segment | ODbL 1.0 |
| [TomTom Traffic Index 2025 (Jakarta)](https://www.tomtom.com/traffic-index/city/jakarta/) | Dimensionless normalized 7×24 multipliers only (no raw speed tables stored) | Public index reference |
| [BMKG Open Data & Nowcast CAP](https://api.bmkg.go.id/publik/prakiraan-cuaca) | Live 44-kecamatan weather forecasts & DKI storm alert polygons | Indonesian public open data |
| [PetaBencana.id](https://petabencana.id/) | Live flood zones (`admin=ID-JK`, 24h freshness filter) | Open civic data |

## Honest Limitations

- **No live vehicle GPS, live crowd sensors, or live Gojek/Grab quotes** — ETAs and *ojol* fares are honest ranges based on published schedules, historical patterns, and weather/flood modifiers.
- **Historical traffic coverage is uneven** — Length-weighted match rate (`<=100m`) is **83.1%** across TransJakarta buses and **64.1%** across Mikrotrans loops (with blind spots in parts of East Jakarta; 4 `JAK.*` lines fall back to area estimates). Rail is modeled as traffic-immune.
- **Place search is a static open-data snapshot (vs Google Maps)** — Covers **200,688** mainland DKI places/streets/*gang*/POIs via release `places-db-v1` on Vercel (`0 MB` in browser), but has no live business hours, reviews, phone numbers, house numbers, or same-day openings/closures. GitHub Pages runs Layer 1 only (`6,308` indexed entries). Drop a map pin for exact coordinates.
- **Core DKI Jakarta only** — Jabodetabek suburbs outside DKI borders are out of scope for v1.
- **Mistake report persistence on Vercel** — Defaults to ephemeral `/tmp/dipjkt.db` until `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are configured.
