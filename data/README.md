# Canonical Data (`data/`)

Single-source-of-truth JSON datasets shared by **both** the Rust backend (`DATA_DIR`) and the React PWA offline bundle (Vite manual chunks `transit-data` and `dipml-data`).

## Files

| File | Size | Version / Generated | Contents |
| :--- | ---: | :--- | :--- |
| `transit_network.json` | 2,683,693 B (~2.56 MiB) | `2.0.0` (`2026-12-29`) | **202** Core DKI Jakarta lines, **6,807** stops, **52** marked interchange stops (`isInterchange: true`; 1,742 stops serve >1 line), **5** `crowdedHubIds`, **70,032** HD road-snapped path vertices. |
| `dipml_traffic.json` | 158,532 B (~154.8 KB) | `1.0.0` (`2026-12-29`) | Historical traffic delay factors for all **202** lines across **8** periods, normalized 7×24 `cityCurve`, **473** spatial grid cells (`0.015°`), **25** `ganjilGenapRoads`, and `cfdBox`. Built by [../scripts/README.md](../scripts/README.md). |
| `places.json` | 19,565 B (~19.1 KB) | `1.0.0` | **54** curated Jakarta landmarks/hubs, **10** `featuredPlaceIds`, and **4** `quickTrips` (used for starter search alongside all 6,807 stops). |
| `jakarta_kecamatan.json` | 13,101 B (~12.8 KB) | verified | **44** DKI Jakarta *kecamatan* ADM4 mappings (**42** mainland + **2** Kepulauan Seribu islands) powering hyperlocal BMKG fetches, strict DKI CAP alert filtering, and `POST /api/weather-votes` validation. |

## `transit_network.json` Breakdown

| Mode / Tier | Lines | Stops | Source |
| :--- | ---: | ---: | :--- |
| MRT Jakarta (`mrt`, `rail`) | 1 | 13 | `osm-curated` |
| LRT Jakarta & Jabodebek (`lrt`, `rail`) | 2 | 18 | `osm-curated` |
| KRL Commuter Line core (`krl`, `rail`) | 6 | 38 | `osm-curated` |
| TransJakarta BRT (`tj`, `brt`, 24h) | 14 | 1,532 *(all TJ)* | `tj-gtfs` |
| TransJakarta cross-corridor (`tj`, `cross`) | 17 | *(included above)* | `tj-gtfs` |
| TransJakarta feeder (`tj`, `feeder`) | 64 | *(included above)* | `tj-gtfs` |
| Mikrotrans / JakLingko (`mikrotrans`, 71 loops, Rp0) | 98 | 5,206 | `tj-gtfs` |

- `crowdedHubIds`: `krl-manggarai`, `krl-tanah-abang`, `krl-sudirman`, `mrt-dukuh-atas`, `krl-duri`.
- Road paths are kept unsimplified (`70,032` vertices) for accurate street tracing on MapLibre.
- `places.json` covers only curated landmarks (plus the 6,807 transit stops indexed at runtime). Full street/alley (*gang*) search remains `[UNSOLVED]` in [../PRD.md](../PRD.md).

## `dipml_traffic.json` Coverage & Provenance

Sources ($0, non-commercial portfolio use):
1. **Zenodo v2 Jakarta Traffic** (`10.5281/zenodo.19211072`, ODbL 1.0) — 246.2M raw 15-min observations across 14,912 OSM-matched segments (Mar 2025 – Mar 2026), cleaned to well-sampled segments (`n >= 1000` for 3h/6h windows, `n >= 600` for 2h windows).
2. **TomTom Traffic Index 2025 Jakarta** — Dimensionless normalized 7×24 multipliers averaging `1.000` per period across Mon–Sun (clamped `[0.35, 1.85]`). Raw proprietary speed tables are **not** stored.
3. **Runtime enrichment (optional, not baked here):** BMKG ADM4 weather + CAP nowcast alerts and PetaBencana.id flood TopoJSON (`24h` freshness filter).

Honest road-match coverage (`<=100m`, length-weighted against cleaned Zenodo v2 segments):

| Group | Length-weighted 100m | Unweighted mean 100m | Unweighted mean 50m |
| :--- | ---: | ---: | ---: |
| TransJakarta bus (95 lines) | **83.1%** | 82.1% | 70.6% |
| — BRT (14 lines) | 83.5% | 83.0% | — |
| — Cross-corridor (17 lines) | 85.7% | 86.5% | — |
| — Feeder (64 lines) | 82.1% | 80.7% | — |
| Mikrotrans (98 lines) | **64.1%** | 63.5% | 49.5% |
| Rail (9 lines) | Traffic-immune | — | — |

Confidence labels across all **202** lines:
- `rail_immune`: **9** (MRT, LRT, KRL)
- `road_data` (`>=70%` at 100m & `>=3` segments): **118** (84 TJ, 34 Mikrotrans)
- `partial_road` (`35–69%` at 100m & `>=1` segment): **71** (11 TJ, 60 Mikrotrans)
- `area_estimate` (`<35%` at 100m or `0` segments): **4** — `jak-16` (31.1%), `jak-20` (29.8%), `jak-22` (25.9%), `jak-37` (13.6%), concentrated in East Jakarta blind spots.

## Editing Rules

- Keep JSON keys camelCase and valid against both `src/types.ts` / `src/data/*.ts` and `backend/src/models.rs` / `backend/src/data.rs`.
- Do not hand-edit `dipml_traffic.json`; regenerate it with `scripts/build_dipml_data.py` so validation (`no NaN/Inf`, all 202 lines present) runs automatically.
- Run both `npm run typecheck` and `npm run backend:test` after any change in `data/`.
