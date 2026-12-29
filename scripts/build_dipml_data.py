#!/usr/bin/env python3
"""
Build compact historical traffic dataset (`data/dipml_traffic.json`) for DipML Path B.

Sources (100% $0, non-commercial CV/portfolio project):
1. Zenodo v2 Jakarta traffic dataset (DOI: 10.5281/zenodo.19211072, ODbL 1.0):
   246.2M+ 15-min observations (Mar 2025 – Mar 2026) across 14,912 OSM-matched segments
   aggregated into 8 time-of-day periods.
2. TomTom Traffic Index 2025 Jakarta 7x24 driving patterns (center & metro zones):
   Used ONLY to derive dimensionless normalized 7x24 multipliers (period mean = 1.0 across
   Mon–Sun) and normalized baseline delay factors (1.00–2.20). Raw proprietary speed tables
   are NOT stored verbatim.
3. `data/transit_network.json`:
   Single-source-of-truth 202 Core DKI Jakarta lines (9 rail, 193 road).

Data hygiene rules:
- Filter Zenodo v2 segments to well-sampled observations:
  `jam_factor_count >= 1000` for 3h/6h windows, `>= 600` for 2h windows.
- Segment delay factor = clamp(free_flow_mean / speed_mean, 1.0, 2.8).
- Normalized cityCurve multipliers = D(day, hour) / mean_{Mon..Sun, period}(D),
  where D = clamp(fv / v, 1.0, 2.20), clamped to [0.35, 1.85] and re-normalized so each
  period averages 1.000 across Mon–Sun. Applying `road_delay * dayHourMultiplier`
  (clamped to [1.0, 2.8]) preserves Zenodo v2's real 7-day average per corridor without
  overnight /0 spikes.
- Length-weighted matching of all 193 road transit lines against cleaned Zenodo v2
  polylines within 100m (reporting both 50m and 100m coverage), blended honestly with
  zone baseline delay for unmatched km.
- Target output size: < 250 KB raw (compact JSON, floats rounded to 3 decimals).

Profile heuristic (`office` | `balanced` | `hangout`):
- Score each road line from both its route name and matched OSM road lengths:
  * `office` keywords: sudirman, thamrin, gatot subroto, kuningan, rasuna said,
    simatupang, tanah abang, medan merdeka, mt haryono, m.t. haryono, s. parman,
    siswondo parman, di panjaitan, d.i. panjaitan, ahmad yani, gajah mada, hayam wuruk,
    slipi, pancoran, senayan, semanggi, cawang, tendean, satrio, casablanca,
    kebon sirih, budi kemuliaan, abdul muis, balai kota, galunggung, dukuh atas.
  * `hangout` keywords: kemang, senopati, sabang, menteng, pik, pantai indah kapuk,
    pantai maju, kelapa gading, ancol, kota tua, scbd, gunawarman, suryo,
    wolter monginsidi, panglima polim, melawai, cikini, dharmawangsa, blok m.
  * If route is specifically a lifestyle corridor (matches hangout keywords in route
    name or >= 25% of named matched length, and NOT dominated by primary CBD spines
    Sudirman/Thamrin/Gatot Subroto/Kuningan/Simatupang), classify `"hangout"`.
  * Else if office score >= 1 (or >= 20% named matched length on CBD/arterial spines),
    classify `"office"`.
  * Else `"balanced"`.
"""

from __future__ import annotations

import argparse
import ast
import datetime as dt
import json
import math
import os
import re
import sqlite3
import struct
import sys
from collections import Counter, defaultdict
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

# ---------------------------------------------------------------------------
# Default paths (relative to repo root where applicable)
# ---------------------------------------------------------------------------
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEFAULT_ZENODO_DIR = (
    r"C:\Users\iwank\.gemini\antigravity\brain\749d012a-a96b-4dd0-8b90-7b6d06d8b650"
    r"\scratch\zenodo_v2\extracted\zenodo_export"
)
DEFAULT_TOMTOM_JSON = (
    r"C:\Users\iwank\.gemini\antigravity\brain\749d012a-a96b-4dd0-8b90-7b6d06d8b650"
    r"\scratch\calibration\tomtom_jkt_check.json"
)
DEFAULT_TRANSIT_JSON = os.path.join(REPO_ROOT, "data", "transit_network.json")
DEFAULT_OUTPUT_JSON = os.path.join(REPO_ROOT, "data", "dipml_traffic.json")

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
PERIODS = [
    {"id": "night", "label": "Night", "startHour": 0, "endHour": 6, "minCount": 1000},
    {"id": "morning_peak", "label": "Morning rush", "startHour": 6, "endHour": 9, "minCount": 1000},
    {"id": "morning_offpeak", "label": "Late morning", "startHour": 9, "endHour": 12, "minCount": 1000},
    {"id": "lunch_hours", "label": "Midday", "startHour": 12, "endHour": 14, "minCount": 600},
    {"id": "afternoon_offpeak", "label": "Afternoon", "startHour": 14, "endHour": 16, "minCount": 600},
    {"id": "evening_peak", "label": "Evening rush", "startHour": 16, "endHour": 19, "minCount": 1000},
    {"id": "evening_offpeak", "label": "Evening", "startHour": 19, "endHour": 22, "minCount": 1000},
    {"id": "late_night", "label": "Late night", "startHour": 22, "endHour": 24, "minCount": 600},
]

DAY_NAMES = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]

# Jakarta local equirectangular projection anchored at -6.20 lat, 106.82 lng
REF_LAT = -6.20
REF_LNG = 106.82
M_PER_DEG_LAT = 110574.0
M_PER_DEG_LNG = 111320.0 * math.cos(math.radians(REF_LAT))

# Inner Jakarta core box matching TomTom Center vs Metro split (roughly Central + inner South/West/East)
CENTER_BOX = {"minLng": 106.785, "maxLng": 106.875, "minLat": -6.255, "maxLat": -6.145}

# Car Free Day (CFD) core box (Sudirman–Thamrin, Sundays 06:00–10:00 WIB)
CFD_BOX = {"minLng": 106.805, "maxLng": 106.835, "minLat": -6.235, "maxLat": -6.178}

# Grid bounds covering Core DKI Jakarta transit footprint
GRID_MIN_LNG = 106.66
GRID_MAX_LNG = 107.02
GRID_MIN_LAT = -6.42
GRID_MAX_LAT = -6.05

# Delay factor and multiplier clamps
DELAY_MIN = 1.0
DELAY_MAX = 2.8
BASELINE_DELAY_MIN = 1.0
BASELINE_DELAY_MAX = 2.2
MULT_MIN = 0.35
MULT_MAX = 1.85

# Official 25 Jakarta Odd-Even (Ganjil-Genap) corridors (Pergub DKI Jakarta 88/2019 & current policy).
# Stored as canonical lowercase street substrings exported to `ganjilGenapRoads`.
GANJIL_GENAP_ROADS = [
    "pintu besar selatan",
    "gajah mada",
    "hayam wuruk",
    "majapahit",
    "medan merdeka barat",
    "mh thamrin",
    "jenderal sudirman",
    "sisingamangaraja",
    "panglima polim",
    "fatmawati",
    "suryopranoto",
    "balikpapan",
    "kyai caringin",
    "tomang raya",
    "s. parman",
    "gatot subroto",
    "mt haryono",
    "hr rasuna said",
    "di panjaitan",
    "ahmad yani",
    "pramuka",
    "salemba raya",
    "kramat raya",
    "stasiun senen",
    "gunung sahari",
]

# Extra OSM spelling variants mapped to canonical GG matching
GG_MATCH_PATTERNS = GANJIL_GENAP_ROADS + [
    "m.h. thamrin",
    "husni thamrin",
    "sudirman",
    "s parman",
    "siswondo parman",
    "m.t. haryono",
    "letjen m.t. haryono",
    "letjen mt haryono",
    "h.r. rasuna said",
    "rasuna said",
    "d.i. panjaitan",
    "mayjen d.i. panjaitan",
    "mayjen di panjaitan",
    "jenderal a. yani",
    "a. yani",
    "jenderal ahmad yani",
    "salemba",
]

# Strict CFD road substrings (used alongside CFD_BOX so side streets in Setiabudi/Menteng aren't false-flagged)
CFD_ROAD_KEYWORDS = [
    "jenderal sudirman",
    "husni thamrin",
    "mh thamrin",
    "m.h. thamrin",
    "medan merdeka barat",
    "sisingamangaraja",
]

HANGOUT_NAME_KEYWORDS = [
    "kemang",
    "senopati",
    "sabang",
    "menteng",
    "pik",
    "pantai indah kapuk",
    "pantai maju",
    "kelapa gading",
    "ancol",
    "kota tua",
    "scbd",
    "gunawarman",
    "suryo",
    "wolter monginsidi",
    "panglima polim",
    "melawai",
    "cikini",
    "dharmawangsa",
    "wahid hasyim",
    "blok m",
]

HANGOUT_ROAD_KEYWORDS = [
    "kemang raya",
    "kemang utara",
    "kemang selatan",
    "kemang timur",
    "senopati",
    "gunawarman",
    "suryo",
    "wolter monginsidi",
    "melawai",
    "agus salim",  # Jl. Sabang
    "wahid hasyim",
    "cikini raya",
    "pantai indah kapuk",
    "boulevard barat",
    "boulevard timur",
    "boulevard raya",
    "lodan timur",
    "lodan raya",
    "ancol",
    "dharmawangsa",
    "panglima polim",
]

OFFICE_SPINE_KEYWORDS = [
    "sudirman",
    "thamrin",
    "gatot subroto",
    "kuningan",
    "rasuna said",
    "simatupang",
    "tanah abang",
    "medan merdeka",
    "mt haryono",
    "m.t. haryono",
    "s. parman",
    "s parman",
    "siswondo parman",
    "di panjaitan",
    "d.i. panjaitan",
    "ahmad yani",
    "gajah mada",
    "hayam wuruk",
    "slipi",
    "pancoran",
    "senayan",
    "semanggi",
    "cawang",
    "tendean",
    "satrio",
    "casablanca",
    "kebon sirih",
    "budi kemuliaan",
    "abdul muis",
    "balai kota",
    "galunggung",
    "dukuh atas",
]

MAJOR_OFFICE_ROADS = [
    "jenderal sudirman",
    "husni thamrin",
    "mh thamrin",
    "gatot subroto",
    "rasuna said",
    "simatupang",
    "mt haryono",
    "m.t. haryono",
    "siswondo parman",
    "s. parman",
]


# ---------------------------------------------------------------------------
# Geometry & parsing helpers
# ---------------------------------------------------------------------------
def to_xy(lng: float, lat: float) -> Tuple[float, float]:
    return (lng - REF_LNG) * M_PER_DEG_LNG, (lat - REF_LAT) * M_PER_DEG_LAT


def parse_wkb_lines(blob: bytes, off: int) -> Tuple[List[List[Tuple[float, float]]], int]:
    """Parse WKB LineString/MultiLineString into list of polylines [(lng, lat), ...]."""
    byte_order = blob[off]
    endian = "<" if byte_order == 1 else ">"
    gtype = struct.unpack_from(endian + "I", blob, off + 1)[0]
    base_type = gtype % 1000
    has_z = (gtype & 0x80000000) != 0 or (1000 <= gtype < 2000) or (3000 <= gtype < 4000)
    has_m = (gtype & 0x40000000) != 0 or (2000 <= gtype < 3000) or (3000 <= gtype < 4000)
    stride = 16 + (8 if has_z else 0) + (8 if has_m else 0)
    pos = off + 5
    if gtype & 0x20000000:
        pos += 4
    lines: List[List[Tuple[float, float]]] = []
    if base_type == 2:  # LineString
        npts = struct.unpack_from(endian + "I", blob, pos)[0]
        pos += 4
        pts: List[Tuple[float, float]] = []
        for _ in range(npts):
            x, y = struct.unpack_from(endian + "dd", blob, pos)
            pts.append((x, y))
            pos += stride
        if len(pts) >= 2:
            lines.append(pts)
    elif base_type == 5:  # MultiLineString
        nlines = struct.unpack_from(endian + "I", blob, pos)[0]
        pos += 4
        for _ in range(nlines):
            sub_lines, pos = parse_wkb_lines(blob, pos)
            lines.extend(sub_lines)
    return lines, pos


def parse_gpkg_geom(blob: Optional[bytes]) -> List[List[Tuple[float, float]]]:
    if not blob or len(blob) < 8 or blob[:2] != b"GP":
        return []
    flags = blob[3]
    env_ind = (flags >> 1) & 0x07
    env_bytes = {0: 0, 1: 32, 2: 48, 3: 48, 4: 64}.get(env_ind, 0)
    wkb_off = 8 + env_bytes
    if wkb_off + 5 > len(blob):
        return []
    lines, _ = parse_wkb_lines(blob, wkb_off)
    return lines


def parse_osm_names(raw_name: object) -> List[str]:
    """Parse OSM name field which may be a plain string or Python list literal string."""
    if raw_name is None:
        return []
    s = str(raw_name).strip()
    if not s:
        return []
    if s.startswith("[") and s.endswith("]"):
        try:
            parsed = ast.literal_eval(s)
            if isinstance(parsed, (list, tuple)):
                return [str(x).strip() for x in parsed if str(x).strip()]
        except Exception:
            pass
    return [s]


def shorten_road_name(name: str) -> str:
    """Tidy verbose Indonesian street prefix while keeping full legibility."""
    s = re.sub(r"\s+", " ", name.strip())
    s = re.sub(r"^Jalan\s+", "Jl. ", s, flags=re.IGNORECASE)
    s = s.replace("Muhammad Husni Thamrin", "M.H. Thamrin")
    s = s.replace("Mohammad Husni Thamrin", "M.H. Thamrin")
    s = s.replace("Tahi Bonar Simatupang", "TB Simatupang")
    s = s.replace("Jenderal ", "Jend. ")
    return s


def clamp(x: float, lo: float, hi: float) -> float:
    return lo if x < lo else (hi if x > hi else x)


def r3(x: float) -> float:
    if not math.isfinite(x):
        raise ValueError(f"Non-finite float encountered: {x}")
    v = round(float(x), 3)
    return 0.0 if v == 0.0 else v


def r1(x: float) -> float:
    if not math.isfinite(x):
        raise ValueError(f"Non-finite float encountered: {x}")
    v = round(float(x), 1)
    return 0.0 if v == 0.0 else v


def point_to_segment_dist_sq(
    px: float, py: float, ax: float, ay: float, bx: float, by: float
) -> float:
    dx = bx - ax
    dy = by - ay
    denom = dx * dx + dy * dy
    if denom == 0.0:
        ex = px - ax
        ey = py - ay
        return ex * ex + ey * ey
    t = ((px - ax) * dx + (py - ay) * dy) / denom
    if t < 0.0:
        t = 0.0
    elif t > 1.0:
        t = 1.0
    cx = ax + t * dx
    cy = ay + t * dy
    ex = px - cx
    ey = py - cy
    return ex * ex + ey * ey


def in_box(lng: float, lat: float, box: dict) -> bool:
    return (
        box["minLng"] <= lng <= box["maxLng"]
        and box["minLat"] <= lat <= box["maxLat"]
    )


def matches_gg(name_lower: str) -> bool:
    return any(pat in name_lower for pat in GG_MATCH_PATTERNS)


def matches_cfd_road(name_lower: str) -> bool:
    return any(pat in name_lower for pat in CFD_ROAD_KEYWORDS)


# ---------------------------------------------------------------------------
# 1. Build normalized 7x24 curves from TomTom Jakarta 2025
# ---------------------------------------------------------------------------
def build_city_curve(tomtom_json_path: str) -> Tuple[dict, Dict[str, List[float]]]:
    with open(tomtom_json_path, "r", encoding="utf-8") as f:
        tt = json.load(f)

    wh = tt["weekHourData"]
    city_curve: dict = {}
    zone_period_baseline: Dict[str, List[float]] = {}

    for zone in ("center", "metro"):
        raw = {}
        for row in wh[zone]:
            day_str, hour_str = row["time"].split("-")
            day_idx = DAY_NAMES.index(day_str)
            hour_idx = int(hour_str)
            v = float(row["v"])
            fv = float(row["fv"])
            c = float(row["c"])
            if v > 0 and fv > 0:
                delay = fv / v
            else:
                delay = 1.0 + max(0.0, c) / 100.0
            raw[(day_idx, hour_idx)] = clamp(delay, BASELINE_DELAY_MIN, BASELINE_DELAY_MAX)

        # Ensure full 7x24 coverage
        if len(raw) != 168:
            raise ValueError(f"Expected 168 buckets for zone '{zone}', got {len(raw)}")

        mult_matrix = [[1.0] * 24 for _ in range(7)]
        base_matrix = [[1.0] * 24 for _ in range(7)]
        p_baselines: List[float] = []

        for d in range(7):
            for h in range(24):
                base_matrix[d][h] = r3(raw[(d, h)])

        for p in PERIODS:
            h0, h1 = p["startHour"], p["endHour"]
            vals = [raw[(d, h)] for d in range(7) for h in range(h0, h1)]
            mean_d = sum(vals) / len(vals)
            p_baselines.append(mean_d)

            if mean_d <= 1e-6:
                ratios = [1.0] * len(vals)
            else:
                ratios = [clamp(v / mean_d, MULT_MIN, MULT_MAX) for v in vals]
                # Re-normalize once after clamping so Mon–Sun period average is strictly 1.000
                r_mean = sum(ratios) / len(ratios)
                ratios = [clamp(r / r_mean, MULT_MIN, MULT_MAX) for r in ratios]

            idx = 0
            for d in range(7):
                for h in range(h0, h1):
                    mult_matrix[d][h] = r3(ratios[idx])
                    idx += 1

        city_curve[zone] = {
            "dayHourMultiplier": mult_matrix,
            "baselineDelayFactor": base_matrix,
        }
        zone_period_baseline[zone] = p_baselines

    return city_curve, zone_period_baseline


# ---------------------------------------------------------------------------
# 2. Load cleaned Zenodo v2 segments & OSM road names
# ---------------------------------------------------------------------------
def load_zenodo_segments(zenodo_dir: str):
    """
    Returns:
      seg_geoms: list of polylines (each polyline is list of (x_m, y_m)) per seg_idx
      seg_meta: list of dicts {id, names, names_lower, centroid_lng, centroid_lat, is_gg, is_cfd_road}
      seg_delay: np.ndarray shape (N, 8), NaN where filtered out
      seg_jf: np.ndarray shape (N, 8), NaN where filtered out
      city_avg_jf: list of 8 filtered citywide mean jam_factor values
      city_avg_delay: list of 8 filtered citywide mean delay values
    """
    seg_id_to_idx: Dict[str, int] = {}
    seg_ids: List[str] = []
    seg_geom_xy: List[List[Tuple[float, float]]] = []
    seg_centroids: List[Tuple[float, float]] = []
    period_data: List[Dict[int, Tuple[float, float]]] = []
    city_avg_jf: List[float] = []
    city_avg_delay: List[float] = []
    total_obs_kept = 0
    total_rows_raw = 0

    for p_idx, p in enumerate(PERIODS):
        pid = p["id"]
        min_cnt = p["minCount"]
        gpkg = os.path.join(zenodo_dir, f"{pid}_jkt.gpkg")
        if not os.path.exists(gpkg):
            raise FileNotFoundError(f"Missing GeoPackage: {gpkg}")
        con = sqlite3.connect(f"file:{gpkg}?mode=ro", uri=True)
        cur = con.cursor()
        rows = cur.execute(
            f'SELECT osm_composite_id, geom, jam_factor_mean, jam_factor_count, '
            f'speed_mean, free_flow_mean FROM "{pid}_jkt"'
        ).fetchall()
        con.close()

        total_rows_raw += len(rows)
        pdata: Dict[int, Tuple[float, float]] = {}
        jfs: List[float] = []
        delays: List[float] = []

        for cid, blob, jf, jfc, sp, ff in rows:
            if (
                jfc is None
                or jfc < min_cnt
                or jf is None
                or sp is None
                or ff is None
                or sp <= 0
                or ff <= 0
                or not (math.isfinite(jf) and math.isfinite(sp) and math.isfinite(ff))
            ):
                continue

            if cid not in seg_id_to_idx:
                lines_ll = parse_gpkg_geom(blob)
                if not lines_ll:
                    continue
                lines_xy = [[to_xy(lng, lat) for lng, lat in pl] for pl in lines_ll]
                all_ll = [pt for pl in lines_ll for pt in pl]
                c_lng = sum(pt[0] for pt in all_ll) / len(all_ll)
                c_lat = sum(pt[1] for pt in all_ll) / len(all_ll)
                idx = len(seg_ids)
                seg_id_to_idx[cid] = idx
                seg_ids.append(cid)
                seg_geom_xy.append(lines_xy)
                seg_centroids.append((c_lng, c_lat))
            else:
                idx = seg_id_to_idx[cid]

            delay = clamp(ff / sp, DELAY_MIN, DELAY_MAX)
            jf_c = clamp(jf, 0.0, 10.0)
            pdata[idx] = (delay, jf_c)
            jfs.append(jf_c)
            delays.append(delay)
            total_obs_kept += int(jfc)

        period_data.append(pdata)
        city_avg_jf.append(sum(jfs) / len(jfs))
        city_avg_delay.append(sum(delays) / len(delays))
        print(
            f"  [{pid:18s}] kept {len(pdata):>6,} / {len(rows):>6,} segs "
            f"(min_cnt>={min_cnt}) | meanJF={city_avg_jf[-1]:.3f} meanDelay={city_avg_delay[-1]:.3f}"
        )

    n_segs = len(seg_ids)
    print(f"Total unique cleaned Zenodo v2 segments: {n_segs:,} (obs kept: {total_obs_kept:,})")

    seg_delay = np.full((n_segs, 8), np.nan, dtype=np.float32)
    seg_jf = np.full((n_segs, 8), np.nan, dtype=np.float32)
    for p_idx in range(8):
        for s_idx, (dval, jval) in period_data[p_idx].items():
            seg_delay[s_idx, p_idx] = dval
            seg_jf[s_idx, p_idx] = jval

    # Lookup OSM names from reference GeoPackage
    osm_gpkg = os.path.join(zenodo_dir, "osm_reference", "jkt_osm_reference_20260320.gpkg")
    if not os.path.exists(osm_gpkg):
        raise FileNotFoundError(f"Missing OSM reference GeoPackage: {osm_gpkg}")
    ocon = sqlite3.connect(f"file:{osm_gpkg}?mode=ro", uri=True)
    ocur = ocon.cursor()
    names_by_id: Dict[str, List[str]] = {}
    for cid, raw_name in ocur.execute("SELECT osm_composite_id, name FROM osm_network"):
        if cid in seg_id_to_idx:
            parsed = parse_osm_names(raw_name)
            if parsed:
                names_by_id[cid] = parsed
    ocon.close()

    seg_meta = []
    named_cnt = 0
    gg_cnt = 0
    for i, cid in enumerate(seg_ids):
        names = names_by_id.get(cid, [])
        if names:
            named_cnt += 1
        names_lower = [nm.lower() for nm in names]
        c_lng, c_lat = seg_centroids[i]
        is_gg = any(matches_gg(nl) for nl in names_lower)
        if is_gg:
            gg_cnt += 1
        is_cfd_road = in_box(c_lng, c_lat, CFD_BOX) and any(
            matches_cfd_road(nl) for nl in names_lower
        )
        seg_meta.append(
            {
                "id": cid,
                "names": names,
                "names_lower": names_lower,
                "centroid_lng": c_lng,
                "centroid_lat": c_lat,
                "is_gg": is_gg,
                "is_cfd_road": is_cfd_road,
            }
        )

    print(
        f"Matched OSM names: {named_cnt:,}/{n_segs:,} ({named_cnt/n_segs*100:.1f}%), "
        f"GG-tagged segments: {gg_cnt:,}"
    )

    return seg_geom_xy, seg_meta, seg_delay, seg_jf, city_avg_jf, city_avg_delay


# ---------------------------------------------------------------------------
# 3. Spatial hash index over road segment sub-segments (in local meters)
# ---------------------------------------------------------------------------
def build_spatial_index(seg_geom_xy, bucket_m: float = 120.0):
    """
    Store every individual line segment (ax, ay, bx, by, seg_idx) and index it into
    120m grid buckets expanded by 100m search radius? Better: insert into every bucket
    covering segment bbox, and query ±1 bucket around each sample point (exact 120m margin >= 100m).
    """
    subsegs: List[Tuple[float, float, float, float, int]] = []
    buckets: Dict[Tuple[int, int], List[int]] = defaultdict(list)

    for seg_idx, lines_xy in enumerate(seg_geom_xy):
        for pl in lines_xy:
            for k in range(len(pl) - 1):
                ax, ay = pl[k]
                bx, by = pl[k + 1]
                ss_idx = len(subsegs)
                subsegs.append((ax, ay, bx, by, seg_idx))
                ix0 = int(math.floor(min(ax, bx) / bucket_m))
                ix1 = int(math.floor(max(ax, bx) / bucket_m))
                iy0 = int(math.floor(min(ay, by) / bucket_m))
                iy1 = int(math.floor(max(ay, by) / bucket_m))
                for ix in range(ix0, ix1 + 1):
                    for iy in range(iy0, iy1 + 1):
                        buckets[(ix, iy)].append(ss_idx)

    print(f"Spatial index built: {len(subsegs):,} sub-segments across {len(buckets):,} buckets ({bucket_m}m)")
    return subsegs, buckets, bucket_m


def find_nearby_segments(
    px: float,
    py: float,
    subsegs,
    buckets,
    bucket_m: float,
    max_dist_m: float = 100.0,
) -> List[Tuple[float, int]]:
    """Return sorted list of (dist_m, seg_idx) for unique segments within max_dist_m."""
    ix = int(math.floor(px / bucket_m))
    iy = int(math.floor(py / bucket_m))
    max_d2 = max_dist_m * max_dist_m
    best_by_seg: Dict[int, float] = {}

    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            ss_list = buckets.get((ix + dx, iy + dy))
            if not ss_list:
                continue
            for ss_idx in ss_list:
                ax, ay, bx, by, seg_idx = subsegs[ss_idx]
                d2 = point_to_segment_dist_sq(px, py, ax, ay, bx, by)
                if d2 <= max_d2:
                    prev = best_by_seg.get(seg_idx)
                    if prev is None or d2 < prev:
                        best_by_seg[seg_idx] = d2

    if not best_by_seg:
        return []
    out = [(math.sqrt(d2), seg_idx) for seg_idx, d2 in best_by_seg.items()]
    out.sort(key=lambda t: t[0])
    return out


# ---------------------------------------------------------------------------
# 4. Classify zone & profile
# ---------------------------------------------------------------------------
def classify_profile(
    line_name: str, road_lengths: Counter, total_named_len: float
) -> str:
    nl = line_name.lower()
    # Check primary CBD spine dominance first (e.g. TJ 1 Blok M - Kota runs mainly on Sudirman/Thamrin/Gajah Mada)
    office_road_len = sum(
        w for rname, w in road_lengths.items()
        if any(kw in rname.lower() for kw in MAJOR_OFFICE_ROADS)
    )
    all_office_road_len = sum(
        w for rname, w in road_lengths.items()
        if any(kw in rname.lower() for kw in OFFICE_SPINE_KEYWORDS)
    )
    hangout_road_len = sum(
        w for rname, w in road_lengths.items()
        if any(kw in rname.lower() for kw in HANGOUT_ROAD_KEYWORDS)
    )

    name_hangout = any(kw in nl for kw in HANGOUT_NAME_KEYWORDS)
    name_office = any(kw in nl for kw in OFFICE_SPINE_KEYWORDS)

    # Strong lifestyle routes (Kemang, Ancol, PIK, Pantai Maju, Kelapa Gading, Senopati, Sabang, Menteng, Kota Tua)
    explicit_hangout_name = any(
        kw in nl
        for kw in (
            "kemang",
            "senopati",
            "sabang",
            "menteng",
            "pik",
            "pantai indah kapuk",
            "pantai maju",
            "kelapa gading",
            "ancol",
            "kota tua",
            "scbd",
            "gunawarman",
            "cikini",
            "dharmawangsa",
            "panglima polim",
        )
    )
    office_share = (all_office_road_len / total_named_len) if total_named_len > 0 else 0.0
    major_office_share = (office_road_len / total_named_len) if total_named_len > 0 else 0.0
    hangout_share = (hangout_road_len / total_named_len) if total_named_len > 0 else 0.0

    if explicit_hangout_name and major_office_share < 0.35:
        return "hangout"
    if hangout_share >= 0.25 and major_office_share < 0.25:
        return "hangout"
    if major_office_share >= 0.12 or office_share >= 0.20 or name_office:
        return "office"
    if name_hangout and major_office_share < 0.25:
        return "hangout"
    return "balanced"


# ---------------------------------------------------------------------------
# 5. Match all 202 transit lines
# ---------------------------------------------------------------------------
def build_lines_payload(
    lines: List[dict],
    subsegs,
    buckets,
    bucket_m: float,
    seg_meta,
    seg_delay: np.ndarray,
    seg_jf: np.ndarray,
    zone_period_baseline: Dict[str, List[float]],
    city_avg_jf: List[float],
) -> dict:
    payload = {}
    sample_step_m = 50.0

    conf_counts = Counter()
    prof_counts = Counter()
    zone_counts = Counter()

    for line in lines:
        lid = line["id"]
        tier = line.get("tier", "feeder")
        paths = line.get("paths", [])

        # Determine zone from fraction of vertices in CENTER_BOX
        total_verts = 0
        center_verts = 0
        for pl in paths:
            for lng, lat in pl:
                total_verts += 1
                if in_box(lng, lat, CENTER_BOX):
                    center_verts += 1
        zone = "center" if (total_verts > 0 and center_verts / total_verts >= 0.35) else "metro"
        zone_counts[zone] += 1

        if tier == "rail":
            conf_counts["rail_immune"] += 1
            prof_counts["balanced"] += 1
            payload[lid] = {
                "zone": zone,
                "profile": "balanced",
                "coveragePct50m": 100.0,
                "coveragePct100m": 100.0,
                "confidence": "rail_immune",
                "delayFactorByPeriod": [1.0] * 8,
                "jfMeanByPeriod": [0.0] * 8,
                "sampleSegments": 0,
                "isGanjilGenap": False,
                "isCfdCorridor": False,
                "topRoads": [],
            }
            continue

        # Resample road transit line paths into <= 50m chunks weighted by chunk length
        total_len = 0.0
        matched_len_50 = 0.0
        matched_len_100 = 0.0
        p_w_sum = [0.0] * 8
        p_delay_w = [0.0] * 8
        p_jf_w = [0.0] * 8
        matched_seg_ids = set()
        road_lengths: Counter = Counter()
        total_named_len = 0.0
        gg_matched_len = 0.0
        cfd_matched_len = 0.0
        pts_in_cfd_box = 0

        for pl in paths:
            for k in range(len(pl) - 1):
                lng0, lat0 = pl[k]
                lng1, lat1 = pl[k + 1]
                x0, y0 = to_xy(lng0, lat0)
                x1, y1 = to_xy(lng1, lat1)
                seg_len = math.hypot(x1 - x0, y1 - y0)
                if seg_len < 1e-3:
                    continue
                n_chunks = max(1, int(math.ceil(seg_len / sample_step_m)))
                w = seg_len / n_chunks

                for c_idx in range(n_chunks):
                    t = (c_idx + 0.5) / n_chunks
                    px = x0 + (x1 - x0) * t
                    py = y0 + (y1 - y0) * t
                    plng = lng0 + (lng1 - lng0) * t
                    plat = lat0 + (lat1 - lat0) * t
                    total_len += w
                    if in_box(plng, plat, CFD_BOX):
                        pts_in_cfd_box += 1

                    nearby = find_nearby_segments(px, py, subsegs, buckets, bucket_m, 100.0)
                    if not nearby:
                        continue

                    d_best, s_best = nearby[0]
                    matched_len_100 += w
                    if d_best <= 50.0:
                        matched_len_50 += w
                    matched_seg_ids.add(s_best)

                    meta = seg_meta[s_best]
                    if meta["names"]:
                        primary_name = meta["names"][0]
                        road_lengths[primary_name] += w
                        total_named_len += w
                    if meta["is_gg"]:
                        gg_matched_len += w
                    if meta["is_cfd_road"] or (
                        in_box(plng, plat, CFD_BOX)
                        and any(matches_cfd_road(nl) for nl in meta["names_lower"])
                    ):
                        cfd_matched_len += w

                    # For each period, pick the closest nearby segment valid in that period
                    for p_idx in range(8):
                        for _, s_cand in nearby:
                            dv = seg_delay[s_cand, p_idx]
                            if not math.isnan(dv):
                                p_w_sum[p_idx] += w
                                p_delay_w[p_idx] += w * float(dv)
                                p_jf_w[p_idx] += w * float(seg_jf[s_cand, p_idx])
                                break

        cov50 = (matched_len_50 / total_len * 100.0) if total_len > 0 else 0.0
        cov100 = (matched_len_100 / total_len * 100.0) if total_len > 0 else 0.0
        sample_segs = len(matched_seg_ids)

        if cov100 >= 70.0 and sample_segs >= 3:
            confidence = "road_data"
        elif cov100 >= 35.0 and sample_segs >= 1:
            confidence = "partial_road"
        else:
            confidence = "area_estimate"
        conf_counts[confidence] += 1

        baselines = zone_period_baseline[zone]
        delays_out: List[float] = []
        jfs_out: List[float] = []
        for p_idx in range(8):
            cov_p = (p_w_sum[p_idx] / total_len) if total_len > 0 else 0.0
            cov_p = clamp(cov_p, 0.0, 1.0)
            if p_w_sum[p_idx] > 0:
                road_d = p_delay_w[p_idx] / p_w_sum[p_idx]
                road_j = p_jf_w[p_idx] / p_w_sum[p_idx]
            else:
                road_d = baselines[p_idx]
                road_j = city_avg_jf[p_idx]
            blended_d = clamp(cov_p * road_d + (1.0 - cov_p) * baselines[p_idx], DELAY_MIN, DELAY_MAX)
            blended_j = clamp(cov_p * road_j + (1.0 - cov_p) * city_avg_jf[p_idx], 0.0, 10.0)
            delays_out.append(r3(blended_d))
            jfs_out.append(r3(blended_j))

        top_roads = []
        seen_short = set()
        for raw_nm, _ in road_lengths.most_common(10):
            short = shorten_road_name(raw_nm)
            if short.lower() not in seen_short:
                seen_short.add(short.lower())
                top_roads.append(short)
            if len(top_roads) >= 3:
                break

        # GG if >= 300m or >= 5% of total line length runs on an official GG street
        is_gg = gg_matched_len >= 300.0 or (total_len > 0 and gg_matched_len / total_len >= 0.05)
        # CFD if >= 250m on Sudirman/Thamrin/Medan Merdeka Barat/Sisingamangaraja inside cfdBox
        is_cfd = pts_in_cfd_box > 0 and cfd_matched_len >= 250.0

        profile = classify_profile(line.get("name", ""), road_lengths, total_named_len)
        prof_counts[profile] += 1

        payload[lid] = {
            "zone": zone,
            "profile": profile,
            "coveragePct50m": r1(clamp(cov50, 0.0, 100.0)),
            "coveragePct100m": r1(clamp(cov100, 0.0, 100.0)),
            "confidence": confidence,
            "delayFactorByPeriod": delays_out,
            "jfMeanByPeriod": jfs_out,
            "sampleSegments": int(sample_segs),
            "isGanjilGenap": bool(is_gg),
            "isCfdCorridor": bool(is_cfd),
            "topRoads": top_roads,
        }

    print(f"Lines confidence distribution: {dict(conf_counts)}")
    print(f"Lines profile distribution:    {dict(prof_counts)}")
    print(f"Lines zone distribution:       {dict(zone_counts)}")
    return payload


# ---------------------------------------------------------------------------
# 6. Build compact spatial grid for ojol / point-to-point fallback
# ---------------------------------------------------------------------------
def build_grid_payload(
    seg_meta,
    seg_delay: np.ndarray,
    seg_jf: np.ndarray,
    cell_size_deg: float,
    zone_period_baseline: Dict[str, List[float]],
    city_avg_jf: List[float],
) -> dict:
    buckets: Dict[Tuple[int, int], List[int]] = defaultdict(list)

    for i, meta in enumerate(seg_meta):
        lng = meta["centroid_lng"]
        lat = meta["centroid_lat"]
        if not (GRID_MIN_LNG <= lng <= GRID_MAX_LNG and GRID_MIN_LAT <= lat <= GRID_MAX_LAT):
            continue
        ix = int(math.floor((lng - GRID_MIN_LNG) / cell_size_deg))
        iy = int(math.floor((lat - GRID_MIN_LAT) / cell_size_deg))
        buckets[(ix, iy)].append(i)

    cells = {}
    for (ix, iy), idxs in sorted(buckets.items()):
        c_lng = GRID_MIN_LNG + (ix + 0.5) * cell_size_deg
        c_lat = GRID_MIN_LAT + (iy + 0.5) * cell_size_deg
        zone_char = "c" if in_box(c_lng, c_lat, CENTER_BOX) else "m"
        zone_key = "center" if zone_char == "c" else "metro"
        baselines = zone_period_baseline[zone_key]

        arr_d = seg_delay[idxs, :]
        arr_j = seg_jf[idxs, :]

        d_out = []
        j_out = []
        for p_idx in range(8):
            col_d = arr_d[:, p_idx]
            valid = ~np.isnan(col_d)
            if np.any(valid):
                d_val = clamp(float(np.mean(col_d[valid])), DELAY_MIN, DELAY_MAX)
                j_val = clamp(float(np.mean(arr_j[valid, p_idx])), 0.0, 10.0)
            else:
                d_val = clamp(baselines[p_idx], DELAY_MIN, DELAY_MAX)
                j_val = clamp(city_avg_jf[p_idx], 0.0, 10.0)
            d_out.append(r3(d_val))
            j_out.append(r3(j_val))

        is_gg = any(seg_meta[i]["is_gg"] for i in idxs)
        is_cfd = in_box(c_lng, c_lat, CFD_BOX)

        cells[f"{ix}_{iy}"] = {
            "d": d_out,
            "j": j_out,
            "z": zone_char,
            "n": len(idxs),
            "gg": bool(is_gg),
            "cfd": bool(is_cfd),
        }

    print(f"Grid cells populated: {len(cells)} (cellSizeDeg={cell_size_deg})")
    return {
        "cellSizeDeg": cell_size_deg,
        "minLng": GRID_MIN_LNG,
        "maxLng": GRID_MAX_LNG,
        "minLat": GRID_MIN_LAT,
        "maxLat": GRID_MAX_LAT,
        "cells": cells,
    }


# ---------------------------------------------------------------------------
# 7. Validation & sanity checks
# ---------------------------------------------------------------------------
def validate_no_nonfinite(obj, path="root"):
    if isinstance(obj, float):
        if not math.isfinite(obj):
            raise ValueError(f"Non-finite float at {path}: {obj}")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            validate_no_nonfinite(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            validate_no_nonfinite(v, f"{path}[{i}]")


def sanity_print(data: dict, transit_lines: List[dict]):
    by_id = {l["id"]: l for l in transit_lines}
    lines = data["lines"]

    print("\n=== SANITY CHECK: KEY CORRIDORS ===")
    target_ids = [
        "mrt-ns",
        "tj-1",
        "tj-9",
        "tj-6n",
        "tj-6a",
        "tj-7e",
        "tj-1p",
        "jak-37",
        "jak-102",
        "tj-1a",
        "tj-1w",
        "tj-5",
    ]
    # Also include any line passing Sudirman/Thamrin/Gatot Subroto/Simatupang/Kemang not already listed
    for lid in target_ids:
        if lid not in lines:
            continue
        l = lines[lid]
        name = by_id[lid]["name"]
        d = l["delayFactorByPeriod"]
        print(
            f"  {lid:10s} | {name[:42]:42s} | z={l['zone']:6s} prof={l['profile']:8s} "
            f"conf={l['confidence']:13s} cov50={l['coveragePct50m']:5.1f}% cov100={l['coveragePct100m']:5.1f}% "
            f"n={l['sampleSegments']:4d} GG={str(l['isGanjilGenap']):5s} CFD={str(l['isCfdCorridor']):5s} "
            f"d[night/am/ev/late]=[{d[0]:.2f}/{d[1]:.2f}/{d[5]:.2f}/{d[7]:.2f}] roads={l['topRoads']}"
        )

    print("\n  Top road-data lines matching Thamrin / Sudirman / Gatot Subroto / Kemang / TB Simatupang:")
    for kw in ("thamrin", "sudirman", "gatot subroto", "kemang", "simatupang"):
        hits = [
            (lid, l)
            for lid, l in lines.items()
            if any(kw in r.lower() for r in l["topRoads"])
        ]
        hits.sort(key=lambda t: t[1]["delayFactorByPeriod"][5], reverse=True)
        for lid, l in hits[:3]:
            d = l["delayFactorByPeriod"]
            print(
                f"    [{kw:13s}] {lid:10s} | z={l['zone']:6s} prof={l['profile']:8s} "
                f"ev_d={d[5]:.3f} GG={l['isGanjilGenap']} CFD={l['isCfdCorridor']} roads={l['topRoads']}"
            )

    print("\n=== SANITY CHECK: CITY CURVE PERIOD AVERAGES (should all be ~1.000) ===")
    for zone in ("center", "metro"):
        m = data["cityCurve"][zone]["dayHourMultiplier"]
        b = data["cityCurve"][zone]["baselineDelayFactor"]
        for p in data["periods"]:
            h0, h1 = p["startHour"], p["endHour"]
            mvals = [m[d][h] for d in range(7) for h in range(h0, h1)]
            bvals = [b[d][h] for d in range(7) for h in range(h0, h1)]
            print(
                f"  {zone:6s} {p['id']:18s}: mult_mean={sum(mvals)/len(mvals):.4f} "
                f"[{min(mvals):.3f}..{max(mvals):.3f}] | base_mean={sum(bvals)/len(bvals):.3f} "
                f"[{min(bvals):.3f}..{max(bvals):.3f}]"
            )
        print(
            f"  {zone:6s} Wed 18:00 mult={m[2][18]:.3f} base={b[2][18]:.3f} | "
            f"Fri 19:00 mult={m[4][19]:.3f} base={b[4][19]:.3f} | "
            f"Sun 08:00 mult={m[6][8]:.3f} base={b[6][8]:.3f} | "
            f"Sun 18:00 mult={m[6][18]:.3f} base={b[6][18]:.3f}"
        )


def main():
    parser = argparse.ArgumentParser(description="Build data/dipml_traffic.json for DipML Path B")
    parser.add_argument("--zenodo-dir", default=DEFAULT_ZENODO_DIR)
    parser.add_argument("--tomtom-json", default=DEFAULT_TOMTOM_JSON)
    parser.add_argument("--transit-json", default=DEFAULT_TRANSIT_JSON)
    parser.add_argument("--output", default=DEFAULT_OUTPUT_JSON)
    parser.add_argument("--cell-size", type=float, default=0.015)
    args = parser.parse_args()

    print("1) Loading transit network...")
    with open(args.transit_json, "r", encoding="utf-8") as f:
        transit = json.load(f)
    transit_lines = transit["lines"]
    print(f"   Loaded {len(transit_lines)} lines")

    print("2) Building normalized 7x24 city curves (dimensionless, period mean = 1.0)...")
    city_curve, zone_period_baseline = build_city_curve(args.tomtom_json)

    print("3) Loading & filtering Zenodo v2 Jakarta GeoPackages...")
    seg_geom_xy, seg_meta, seg_delay, seg_jf, city_avg_jf, _ = load_zenodo_segments(args.zenodo_dir)

    print("4) Building spatial hash index...")
    subsegs, buckets, bucket_m = build_spatial_index(seg_geom_xy, bucket_m=120.0)

    print("5) Matching 202 transit lines to Zenodo v2 segments (<=100m, reporting 50m & 100m)...")
    lines_payload = build_lines_payload(
        transit_lines,
        subsegs,
        buckets,
        bucket_m,
        seg_meta,
        seg_delay,
        seg_jf,
        zone_period_baseline,
        city_avg_jf,
    )

    print("6) Building compact grid fallback...")
    grid_payload = build_grid_payload(
        seg_meta, seg_delay, seg_jf, args.cell_size, zone_period_baseline, city_avg_jf
    )

    output = {
        "version": "1.0.0",
        "generatedAt": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "sources": [
            {
                "id": "zenodo-v2",
                "name": "Zenodo v2 Jakarta Traffic (2025–2026)",
                "note": "14,912 OSM-matched segments, 246.2M 15-min observations (Mar 2025 – Mar 2026), filtered to n>=1000 (3h/6h) / n>=600 (2h); ODbL 1.0",
                "url": "https://doi.org/10.5281/zenodo.19211072",
            },
            {
                "id": "tomtom-shape",
                "name": "TomTom Traffic Index 2025 Jakarta (Normalized Curve)",
                "note": "Dimensionless 7x24 day/hour multipliers normalized to mean 1.0 per period across Mon–Sun (no raw speed tables stored)",
                "url": "https://www.tomtom.com/traffic-index/city/jakarta/",
            },
            {
                "id": "bmkg",
                "name": "BMKG Open Weather API",
                "note": "Live ADM4 Jakarta weather forecast & CAP nowcast alerts (optional runtime enrichment)",
                "url": "https://api.bmkg.go.id/publik/prakiraan-cuaca",
            },
            {
                "id": "petabencana",
                "name": "PetaBencana.id",
                "note": "Live Jakarta flood state TopoJSON & citizen flood reports (optional runtime enrichment)",
                "url": "https://data.petabencana.id/floods?admin=ID-JK&minimum_state=1",
            },
        ],
        "periods": [
            {
                "id": p["id"],
                "label": p["label"],
                "startHour": p["startHour"],
                "endHour": p["endHour"],
            }
            for p in PERIODS
        ],
        "cityCurve": city_curve,
        "lines": lines_payload,
        "grid": grid_payload,
        "ganjilGenapRoads": GANJIL_GENAP_ROADS,
        "cfdBox": CFD_BOX,
    }

    print("7) Validating output...")
    validate_no_nonfinite(output)
    missing = set(l["id"] for l in transit_lines) - set(output["lines"].keys())
    if missing:
        raise RuntimeError(f"Missing lines in output: {missing}")

    os.makedirs(os.path.dirname(args.output), exist_ok=True)
    raw_json = json.dumps(output, separators=(",", ":"), ensure_ascii=False)
    with open(args.output, "w", encoding="utf-8") as f:
        f.write(raw_json)

    size_bytes = len(raw_json.encode("utf-8"))
    print(f"Wrote {args.output} ({size_bytes:,} bytes = {size_bytes/1024:.1f} KB)")
    if size_bytes > 300 * 1024:
        print("WARNING: file exceeds 300 KB!", file=sys.stderr)

    sanity_print(output, transit_lines)


if __name__ == "__main__":
    main()
