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
