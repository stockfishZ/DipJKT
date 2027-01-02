# Offline Data Scripts (`scripts/`)

Reproducible offline builder scripts used to generate datasets committed to `data/`. Nothing in this folder runs at request time.

## `build_dipml_data.py`

Builds `data/dipml_traffic.json` (DipML Path B historical traffic model) from open Jakarta datasets and `data/transit_network.json`.

### Inputs

| Flag | Purpose |
| :--- | :--- |
| `--zenodo-dir` | Directory containing Zenodo v2 Jakarta GeoPackages (`<period>_jkt.gpkg` + `osm_reference/jkt_osm_reference_20260320.gpkg`, DOI `10.5281/zenodo.19211072`). |
| `--tomtom-json` | Reference JSON with Jakarta 2025 `center`/`metro` 7×24 pattern used only to compute dimensionless normalized multipliers. |
| `--transit-json` | Canonical transit lines (default: `data/transit_network.json`). |
| `--output` | Target JSON path (default: `data/dipml_traffic.json`). |
| `--cell-size` | Spatial grid resolution in degrees (default: `0.015`). |

> External downloads are kept outside the repository. Pass `--zenodo-dir` and `--tomtom-json` explicitly when running on another machine (the built-in defaults point to local scratch paths).

### Processing & Hygiene Rules

1. **Sample filtering:** Drops sparse Zenodo v2 segments — keeps `jam_factor_count >= 1000` for 3h/6h periods and `>= 600` for 2h periods (`lunch_hours`, `afternoon_offpeak`, `late_night`).
2. **Segment delay factor:** `clamp(free_flow_mean / speed_mean, 1.0, 2.8)`.
3. **Normalized 7×24 curve:** Computes `D = clamp(fv / v, 1.0, 2.2)`, divides by each period's Mon–Sun mean, clamps multipliers to `[0.35, 1.85]`, and re-normalizes so every period averages `1.000`. No raw TomTom speed tables are written.
4. **Line matching:** Resamples each road line into `<=50m` chunks, matches against cleaned Zenodo v2 polylines within `100m` (reporting both `coveragePct50m` and `coveragePct100m`), and blends unmatched km with the zone baseline (`center` vs `metro`).
5. **Corridor profile heuristic:** Classifies road lines as `office`, `hangout`, or `balanced` from route names and matched OSM road lengths.
6. **Confidence cutoffs:**
   - `road_data`: `coveragePct100m >= 70.0` and `sampleSegments >= 3`
   - `partial_road`: `coveragePct100m >= 35.0` and `sampleSegments >= 1`
   - `area_estimate`: below those thresholds
   - `rail_immune`: MRT, LRT, and KRL lines
7. **Validation & packing:** Rejects `NaN`/`Inf`, verifies all 202 lines exist, rounds floats to 3 decimals, and writes compact JSON (`<250 KB`).

### Example Run

```powershell
python scripts/build_dipml_data.py `
  --zenodo-dir "C:\path\to\zenodo_export" `
  --tomtom-json "C:\path\to\tomtom_jkt_check.json" `
  --transit-json data/transit_network.json `
  --output data/dipml_traffic.json
```

Requires Python 3.11+ with `numpy`.

---

## `build_jakarta_places_db.py`

Builds the Layer 2 read-only SQLite FTS5 search database (`jakarta_places.db`, schema `jakarta-fts5-v1`) covering all of mainland DKI Jakarta (`106.68..106.98, -6.37..-6.09`). The built `.db.gz` is hosted as a GitHub Release asset (`places-db-v2` on `stockfishZ/DipJKT`) rather than committed to Git so the repository stays slim.

### Free Open Sources (`$0`, Zero Paid APIs)

1. **OpenStreetMap DKI Jakarta** (`Geofabrik java-latest.osm.pbf`, ODbL 1.0) — extracted via DuckDB C++ `spatial` (`ST_ReadOSM`) into intermediate Parquet tables (`jkt_nodes`, `jkt_rels`, `jkt_ways`):
   - Real mainland admin boundary polygons (`admin_level=5` 5 Kota Administrasi, `admin_level=6` 42 Kecamatan, `admin_level=7`/`8` 262 Kelurahan) assembled with Shapely `polygonize` for exact point-in-polygon clipping (excluding Depok, Bekasi, Tangerang, Bogor, and Kepulauan Seribu) and accurate `district` / `sub_area` tagging.
   - Named `highway` streets (`Jalan`/`Jl.`) and alleys (`Gang`/`Gg.`), deduplicated to single representative road-midpoint entries (`street` per kota, `alley` per kota + `sub_area`).
   - Named POIs (nodes, closed ways, and multipolygon relations) across `amenity`, `shop`, `building`, `office`, `leisure`, `tourism`, `healthcare`, `historic`, `aeroway`, `railway`, `public_transport`, and `place`.
2. **Overture Maps Places** (`s3://overturemaps-us-west-2/release/2026-12-16.0/theme=places/type=place/*`, CC0/CDLA-Permissive-2.0) — queried via DuckDB HTTP/S3 bbox pushdown (never downloads the planet). Supports both `taxonomy` + `basic_category` (`2026-12-16.0`) and legacy `categories` schemas.
3. **`data/jakarta_kecamatan.json`** — canonical 42 mainland kecamatan rows (`id: kec-<id>`, priority `82`) plus nearest-kecamatan fallback.

### CLI Flags

| Flag | Purpose |
| :--- | :--- |
| `--osm-pbf` | Path to Geofabrik `java-latest.osm.pbf`. |
| `--work-dir` | Intermediate Parquet directory (`jkt_{nodes,rels,ways}.parquet`). |
| `--reuse-osm-extract` | Skip `ST_ReadOSM` scan and reuse existing Parquets in `--work-dir`. |
| `--overture-parquet` | Path to local bbox-filtered Overture Places Parquet. |
| `--fetch-overture` | Pull bbox-filtered Overture Places Parquet via DuckDB S3. |
| `--overture-release` | Overture Maps release tag (default: `2026-12-16.0`). |
| `--kecamatan-json` | Canonical `data/jakarta_kecamatan.json` (default: repo file). |
| `--curated-places-json` | Canonical `data/places.json` for Overture landmark geo-consistency filtering (default: repo file). |
| `--transit-network-json` | Canonical `data/transit_network.json` for MRT/LRT/KRL station geo-consistency filtering (default: repo file). |
| `--canonical-max-dist-m` | Max allowed distance (meters) for Overture POIs matching a canonical landmark/station anchor (default: `1500.0`; `2500.0` for wide areas `place-ancol` / `place-pik`). |
| `--output-db` | Target SQLite FTS5 DB path (default: `_scratch/places-build/jakarta_places.db`). |
| `--output-gz` | Target gzip path (default: `<output-db>.gz`, plus `<output-gz>.sha256`). |
| `--duckdb-tmp` | DuckDB temp & extension directory. |
| `--bbox` | Bounding box `min_lng,min_lat,max_lng,max_lat` (default: `106.68,-6.37,106.98,-6.09`). |
| `--min-overture-conf` | Minimum Overture confidence for consumer POIs (default: `0.55`; high-value civic/transit/health/education allowed from `0.48`). |
| `--skip-bench` | Skip the 25-query FTS5 latency benchmark. |

### SQLite FTS5 Schema (`jakarta-fts5-v1`)

- `places_meta (key TEXT PRIMARY KEY, value TEXT)`: `version`, `built_at`, `sources`, `total_count`, `osm_count`, `overture_count`, `osm_overture_count`, `bbox`, `counts_by_category`, `counts_by_district`.
- `places (id TEXT PRIMARY KEY, name, norm_name, category, district, sub_area, lat, lng, priority, source, aliases)` — indexed with `idx_places_norm_name` and `PRAGMA journal_mode = DELETE`.
- `places_fts USING fts5(norm_name, aliases, sub_area, district_search, content='', tokenize='unicode61 remove_diacritics 2')` — inserted with `rowid = places.rowid` (zero duplicated text). Optimized with `INSERT INTO places_fts(places_fts) VALUES('optimize'); VACUUM; ANALYZE;`.
- Categories: `kecamatan`, `kelurahan`, `neighborhood`, `station`, `mall`, `campus`, `landmark`, `office`, `poi`, `street`, `alley`.
- Hygiene: strips phone/WhatsApp spam (`08...`, `WhatsApp`, `cs_08`, `021-...`), address-stuffed `rno` scraper entries, junk/numeric/single-char names, noisy commercial categories below `0.85` confidence, Overture-only out-of-Jakarta city/airport bogus pins (Soetta/Soekarno-Hatta, Depok, Bogor, Tangerang, Bekasi, Karawaci, Alam Sutera, BSD, Sentul, Cikarang, etc.) while preserving Jakarta arterial streets/alleys (`Jl. Raya Bogor`, `Jl. Raya Bekasi`, `Ciputat Raya`) and real DKI landmarks (`Halim Perdanakusuma`, `Terminal Kampung Rambutan`, `Dunia Fantasi`), Overture POIs matching curated landmarks/stations yet >`1.5 km` away (`2.5 km` for Ancol/PIK), guarantees `rs` alias indexing for `rsup`/`rsud`/`rsu`/`rsupn`, demotes retail/kiosk/ATM/musala Overture POIs below `station`/`landmark`/`mall`/`campus`, and deduplicates `(norm_name, 100m)` merging matches to `source="osm+overture"`.

### Current Build (`places-db-v2`, built `2027-01-02`)

- **Total rows:** `199,630` (`osm`: `62,646` | `overture`: `132,569` | `osm+overture`: `4,415`)
- **Overture dropped:** `outside_poly`: `35,601`, `out_of_jkt_city`: `595`, `far_canonical`: `479`, `junk`: `1,469`, `cat_conf`: `142,023` (`180` canonical anchors)
- **By district:** South `57,318`, East `42,294`, West `38,450`, Central `30,975`, North `30,593` (`0` outside mainland DKI Jakarta)
- **By category:** `poi` `146,996`, `street` `24,721`, `office` `10,871`, `alley` `7,484`, `landmark` `4,703`, `campus` `2,088`, `mall` `1,141`, `station` `1,075`, `kelurahan` `262`, `neighborhood` `247`, `kecamatan` `42`
- **Sizes:** `59.81 MB` `.db` (`62,717,952` bytes) / `21.77 MB` `.db.gz` (`22,824,089` bytes)
- **SHA-256 (`.db.gz`):** `e7237cd0c6f255393d5c16e351f5314c01a05813b515e47274692a7d31b020e1`
- **Geo-hygiene audit (`39` queries + assertions):** `0` bogus far (`>1.5 km`) Overture hits across 19/20 checked landmarks/stations (only real `Polsek Metro Tanah Abang` retained), `0` Overture retail/ATM/musala in high-value categories, `0` `rsup`/`rsud`/`rsu` rows missing `rs` alias.
- **Direct FTS5 latency (25 queries, v2):** Cold P50 `2.90 ms`, Warm P50 `2.90 ms` (specific multi-token queries `0.7–6.4 ms`; broad single-token district queries like `jaksel` hit 57k rows at ~81–111 ms without Layer 1 short-circuiting).

### Example Run

```powershell
# Python 3.11+ with duckdb, shapely (keep scratch/cache dirs off C: if preferred)
python scripts/build_jakarta_places_db.py `
  --osm-pbf "D:\Project\DipJKT\_scratch\places-build\downloads\java-latest.osm.pbf" `
  --work-dir "D:\Project\DipJKT\_scratch\places-build\tmp" `
  --overture-parquet "D:\Project\DipJKT\_scratch\places-build\downloads\overture_jakarta_v2.parquet" `
  --fetch-overture `
  --kecamatan-json data/jakarta_kecamatan.json `
  --output-db "D:\Project\DipJKT\_scratch\places-build\jakarta_places.db" `
  --duckdb-tmp "D:\Project\DipJKT\_scratch\places-build\duckdb-tmp"
```
