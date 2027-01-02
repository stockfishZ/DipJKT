# DipJKT

Mobile-first public transit (*transum*) wayfinding PWA for **Core DKI Jakarta**, powered by a **100% Rust** (`Axum`) routing backend and a **React + MapLibre GL** frontend. Built as a non-commercial portfolio project on **$0 free-only data and hosting**.

- **Live full-stack app (recommended):** https://dipjkt.vercel.app *(Rust API + 44-kecamatan BMKG weather, crowdsourced weather votes, storm alerts, PetaBencana floods)*
- **Static fallback (GitHub Pages):** https://stockfishz.github.io/DipJKT/ *(client-side routing; browser CORS limits live BMKG fetches, votes stay local-only)*

> Tip: Set `https://dipjkt.vercel.app` as the **Website** URL in the GitHub repository **About** box so visitors land on the live full-stack build.

## Key Features

- **Calm Arrival Home & Personalized Routing** — Opens onto a frosted label-free map leading into the full planner via **`Lets Dip! →`**. Combines MRT, LRT, core KRL, TransJakarta (BRT, cross-corridor, feeder), Mikrotrans (`JAK.*` loops at Rp0), walking, and branded **Gojek / Grab** (*ojol* / car) bridge legs.
- **Rules + Priority Trip Conditions** — Saved preferences (max walk, *ojol*/car comfort, budget, transfers) plus 1-tap switches (*Heavy bags*, *In a hurry*, *Avoid crowds*). Physical conditions and live/voted rain override softer preferences (e.g., choosing GoCar/GrabCar over GoRide/GrabBike on wet legs), and strict rules fall back gracefully while labeling every relaxed rule.
- **DipML Path B (Historical Traffic Patterns)** — Adjusts road ETAs across 8 time-of-day periods and 7×24 day/hour curves built from open Jakarta traffic observations, leaving rail corridors immune to road congestion.
- **Kecamatan Weather, Confirmation Votes & Floods** — Fetches **44/44** live-verified DKI Jakarta *kecamatan* BMKG forecasts (42 mainland + 2 island), strict DKI-only CAP nowcast storm warnings, and 24h-filtered PetaBencana flood zones. Riders can confirm (`Yes`) or override (`Dry`, `Light rain`, `Heavy rain`, `Storm`) straight inside the glass weather card (`30 min` TTL, instant local re-rank while staying pinned on Route Steps with an inline notice; `>=3` agreeing voters / `>=60%` quorum overrides BMKG for others).
- **Installable Bilingual PWA** — English (`EN`) and Bahasa Indonesia (`ID`), light/dark map themes, offline fallback routing, and auto-updating service worker.

## Architecture at a Glance

```text
React 19 + Vite + Tailwind v4 + MapLibre GL  ──►  Rust Axum API (single binary)
  (offline-capable PWA fallback engine)            ├── In-memory routing + DipML engine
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
| [scripts/README.md](scripts/README.md) | Offline Python builder for `data/dipml_traffic.json` |
| [PRD.md](PRD.md) | Product Requirements Document (v1.2, shipped scope and unsolved items) |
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
| OpenStreetMap / [OpenFreeMap](https://openfreemap.org/) / Valhalla & OSRM | Basemap tiles, rail geometries, road snapping | ODbL 1.0 |
| [Zenodo v2 Jakarta Traffic](https://doi.org/10.5281/zenodo.19211072) (Firman Hadi et al., 2025–2026) | Historical speed/delay averages per road segment | ODbL 1.0 |
| [TomTom Traffic Index 2025 (Jakarta)](https://www.tomtom.com/traffic-index/city/jakarta/) | Dimensionless normalized 7×24 multipliers only (no raw speed tables stored) | Public index reference |
| [BMKG Open Data & Nowcast CAP](https://api.bmkg.go.id/publik/prakiraan-cuaca) | Live 44-kecamatan weather forecasts & DKI storm alert polygons | Indonesian public open data |
| [PetaBencana.id](https://petabencana.id/) | Live flood zones (`admin=ID-JK`, 24h freshness filter) | Open civic data |

## Honest Limitations

- **No live vehicle GPS, live crowd sensors, or live Gojek/Grab quotes** — ETAs and *ojol* fares are honest ranges based on published schedules, historical patterns, and weather/flood modifiers.
- **Historical traffic coverage is uneven** — Length-weighted match rate (`<=100m`) is **83.1%** across TransJakarta buses and **64.1%** across Mikrotrans loops (with blind spots in parts of East Jakarta; 4 `JAK.*` lines fall back to area estimates). Rail is modeled as traffic-immune.
- **Place search is `[UNSOLVED]` for full streets/*gang*** — Searches 54 curated landmarks plus 6,807 transit stops/halte; drop a map pin for exact addresses.
- **Core DKI Jakarta only** — Jabodetabek suburbs outside DKI borders are out of scope for v1.
- **Mistake report persistence on Vercel** — Defaults to ephemeral `/tmp/dipjkt.db` until `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are configured.
