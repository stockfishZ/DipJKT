#!/usr/bin/env python3
"""
Build the Layer 2 read-only SQLite FTS5 search database (`jakarta_places.db`)
covering all of mainland DKI Jakarta (~661 km², bbox 106.68..106.98, -6.37..-6.09).

Sources (100% $0 free open data; zero paid APIs; zero proprietary TomTom):
1. OpenStreetMap DKI Jakarta (Geofabrik `java-latest.osm.pbf`, ODbL 1.0):
   - Extracted via DuckDB C++ `spatial` (`ST_ReadOSM`) into compact local Parquet
     tables (nodes, ways, admin/multipolygon relations) in ~30 seconds.
   - Real OSM admin boundary polygons (`admin_level=5` 5 Kota Administrasi,
     `admin_level=6` Kecamatan, `admin_level=7`/`8` Kelurahan) assembled via
     Shapely `polygonize` for exact point-in-polygon clipping (excluding Depok,
     Bekasi, Tangerang, Bogor, and Kepulauan Seribu) and accurate `district` /
     `sub_area` tagging.
   - Named `highway` streets (`Jalan`/`Jl.`) and alleys (`Gang`/`Gg.`),
     deduplicated into single representative entries (`street` per kota, `alley`
     per kota + `sub_area`) so multi-segment roads never flood results.
   - Named POIs (nodes, closed-way footprints, and multipolygon relations) across
     `amenity`, `shop`, `building`, `office`, `leisure`, `tourism`, `healthcare`,
     `historic`, `aeroway`, `railway`, `public_transport`, and `place`.
2. Overture Maps Places (`s3://overturemaps-us-west-2/release/<ver>/theme=places/type=place/*`,
   CC0/CDLA-Permissive-2.0 via DuckDB HTTP/S3 bbox pushdown — never downloads the planet):
   - Active/confident named POIs inside mainland DKI Jakarta polygons.
   - Supports both `2026-12-16.0` (`taxonomy` + `basic_category`) and legacy
     (`categories`) schemas.
   - Phone/WhatsApp spam and junk names scrubbed.
   - Deduplicated against OSM by `(norm_name, ~80m grid cell)` with 3x3 neighbor
     check; matches merge to `source="osm+overture"` preserving higher priority
     and richer aliases/`sub_area`.
3. `data/jakarta_kecamatan.json`:
   - Canonical 42 mainland kecamatan rows (`id: kec-<id>`, `priority: 82`) and
     nearest-kecamatan fallback if a boundary polygon has a micro-gap.

Output SQLite FTS5 schema (`jakarta-fts5-v1`):
- `places_meta (key TEXT PRIMARY KEY, value TEXT)`
- `places (id, name, norm_name, category, district, sub_area, lat, lng, priority, source, aliases)`
- `places_fts USING fts5(norm_name, aliases, sub_area, district_search, content='', tokenize='unicode61 remove_diacritics 2')`
  inserted with `rowid = places.rowid` (zero duplicated text).
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import gzip
import hashlib
import json
import math
import os
import re
import sqlite3
import sys
import time
import unicodedata
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Set, Tuple

import duckdb
import shapely
from shapely.geometry import LineString, Point
from shapely.ops import polygonize, unary_union
from shapely.strtree import STRtree

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEFAULT_KECAMATAN_JSON = os.path.join(REPO_ROOT, "data", "jakarta_kecamatan.json")
DEFAULT_CURATED_PLACES_JSON = os.path.join(REPO_ROOT, "data", "places.json")
DEFAULT_TRANSIT_NETWORK_JSON = os.path.join(REPO_ROOT, "data", "transit_network.json")
DEFAULT_SCRATCH_DIR = os.path.join(REPO_ROOT, "_scratch", "places-build")
DEFAULT_OVERTURE_RELEASE = "2026-12-16.0"

SCHEMA_VERSION = "jakarta-fts5-v1"
DEDUPE_CELL_DEG = 0.00072  # ~80 m at Jakarta latitude (-6.2)
DEFAULT_CANONICAL_MAX_DIST_M = 1500.0
WIDE_PARK_MAX_DIST_M = 2500.0  # Ancol waterfront spans ~2.5 km E-W (Dufan <-> Ancol Timur)

KOTA_ID_TO_EN = {
    "pusat": "Central Jakarta",
    "selatan": "South Jakarta",
    "barat": "West Jakarta",
    "timur": "East Jakarta",
    "utara": "North Jakarta",
}

DISTRICT_SEARCH_MAP = {
    "Central Jakarta": "central jakarta jakarta pusat jakpus",
    "South Jakarta": "south jakarta jakarta selatan jaksel",
    "West Jakarta": "west jakarta jakarta barat jakbar",
    "East Jakarta": "east jakarta jakarta timur jaktim",
    "North Jakarta": "north jakarta jakarta utara jakut",
}

OSM_KOTA_NAME_TO_EN = {
    "kota administrasi jakarta pusat": "Central Jakarta",
    "jakarta pusat": "Central Jakarta",
    "central jakarta": "Central Jakarta",
    "kota administrasi jakarta selatan": "South Jakarta",
    "jakarta selatan": "South Jakarta",
    "south jakarta": "South Jakarta",
    "kota administrasi jakarta barat": "West Jakarta",
    "jakarta barat": "West Jakarta",
    "west jakarta": "West Jakarta",
    "kota administrasi jakarta timur": "East Jakarta",
    "jakarta timur": "East Jakarta",
    "east jakarta": "East Jakarta",
    "kota administrasi jakarta utara": "North Jakarta",
    "jakarta utara": "North Jakarta",
    "north jakarta": "North Jakarta",
}

# Bidirectional Indonesian/English abbreviations & spelling variants used in aliases
ABBR_PAIRS: List[Tuple[str, str]] = [
    ("jln", "jalan"),
    ("jl", "jalan"),
    ("gg", "gang"),
    ("ps", "pasar"),
    ("st", "stasiun"),
    ("sbr", "seberang"),
    ("sbr", "across"),
    ("seberang", "across"),
    ("rsupn", "rumah sakit umum pusat nasional"),
    ("rsud", "rumah sakit umum daerah"),
    ("rsup", "rumah sakit umum pusat"),
    ("rsu", "rumah sakit umum"),
    ("rs", "rumah sakit"),
    ("sman", "sma negeri"),
    ("smpn", "smp negeri"),
    ("smkn", "smk negeri"),
    ("sdn", "sd negeri"),
    ("term", "terminal"),
    ("perum", "perumahan"),
    ("apt", "apartemen"),
    ("apartemen", "apartment"),
    ("tj", "tanjung"),
    ("kb", "kebon"),
    ("kp", "kampung"),
    ("pd", "pondok"),
    ("kec", "kecamatan"),
    ("kel", "kelurahan"),
    ("univ", "universitas"),
    ("jkt", "jakarta"),
    ("masjid", "mesjid"),
    ("apotek", "apotik"),
    ("mal", "mall"),
]

HIGHWAY_ALLOWED = {
    "motorway",
    "motorway_link",
    "trunk",
    "primary",
    "secondary",
    "tertiary",
    "unclassified",
    "residential",
    "living_street",
    "pedestrian",
    "service",
    "road",
}
HIGHWAY_MAJOR = {"motorway", "trunk", "primary", "secondary"}

MAJOR_STREET_KEYWORDS = (
    "sudirman",
    "thamrin",
    "gatot subroto",
    "simatupang",
    "rasuna said",
    "gajah mada",
    "hayam wuruk",
    "mt haryono",
    "m t haryono",
    "s parman",
    "ahmad yani",
    "casablanca",
    "satrio",
    "medan merdeka",
    "diponegoro",
    "salemba",
    "pramuka",
    "antasari",
    "kemang raya",
    "fatmawati",
    "panjang",
    "daan mogot",
    "kalimalang",
    "perintis kemerdekaan",
    "boulevard barat",
    "boulevard timur",
    "boulevard raya",
    "pantai indah kapuk",
    "yos sudarso",
    "re martadinata",
    "pluit",
    "asia afrika",
    "senopati",
    "wolter monginsidi",
    "panglima polim",
    "iskandarsyah",
    "sisingamangaraja",
    "kebon sirih",
    "wahid hasyim",
)

_NON_ALNUM_RE = re.compile(r"^[\d\s\W_]+$", re.UNICODE)
_REPEAT_CHAR_RE = re.compile(r"^(.)\1{2,}$")
_URL_ONLY_RE = re.compile(r"^(https?://|www\.)\S+$", re.IGNORECASE)
_PHONE_SPAM_RE = re.compile(
    r"(whatsapp|\bwa\b[\s:_.-]*\d|wa\.me|\bcs[\s:_.-]*08|\bcall\s*center\b.{0,12}08"
    r"|(?<!\d)08\d{7,}|(?<!\d)\+?62\s*8\d{7,}|(?<!\d)021[-.\s]*\d{6,})",
    re.IGNORECASE,
)
_OVERTURE_ADDR_SPAM_RE = re.compile(
    r"(\brno\s*$|,\s*(jl\.?|jln\.?|jalan)\s+.{0,40}(jaksel|jakpus|jakbar|jaktim|jakut|jakarta|rno)\b)",
    re.IGNORECASE,
)
_JUNK_EXACT = {
    "test",
    "testing",
    "temp",
    "untitled",
    "unnamed",
    "no name",
    "noname",
    "null",
    "n a",
    "na",
    "none",
    "unknown",
    "home",
    "my home",
    "my house",
    "rumah",
    "rumahku",
    "rumah pribadi",
    "kos",
    "kost",
    "kosan",
    "kontrakan",
    "pribadi",
    "kantor",
    "toko",
    "warung",
    "outlet",
    "store",
    "shop",
    "building",
    "gedung",
    "jalan",
    "gang",
    "parkir",
    "parking",
    "toilet",
    "wc",
    "atm",
    "pos",
    "posko",
    "pos satpam",
    "pos keamanan",
    "gudang",
    "garasi",
    "lapangan",
    "empty",
    "xxx",
    "abc",
    "asdf",
    "qwerty",
}
_ALLEY_PREFIX_RE = re.compile(r"^(gg\.?|gang)\s+", re.IGNORECASE)
_KEC_PREFIX_RE = re.compile(r"^(kecamatan|kec\.?)\s+", re.IGNORECASE)
_KEL_PREFIX_RE = re.compile(r"^(kelurahan|kel\.?)\s+", re.IGNORECASE)
_NON_ASCII_BAD_RE = re.compile(r"[\x00-\x1f\x7f]")

OVERTURE_NOISY_CATEGORIES = {
    "party_and_event_planning",
    "event_or_party_service",
    "party_supply_store",
    "wedding_planning",
    "freight_and_cargo_service",
    "trucking_company",
    "moving_and_storage_service",
    "printing_service",
    "print_shop",
    "automotive_repair",
    "auto_detailing",
    "auto_body_shop",
    "tire_shop",
    "oil_change_station",
    "car_wash",
    "car_dealer",
    "motorcycle_dealer",
    "motorcycle_repair",
    "auto_dealer",
    "auto_parts_store",
    "home_service",
    "plumber",
    "electrician",
    "roofing",
    "pest_control_service",
    "manufacturer",
    "industrial_company",
    "construction_service",
    "contractor",
    "general_contractor",
    "marketing_agency",
    "advertising_agency",
    "graphic_designer",
    "web_designer",
    "it_service_and_computer_repair",
    "employment_agency",
    "staffing_agency",
    "legal_services",
    "ip_and_internet_law",
    "real_estate_service",
    "real_estate_agent",
    "housing_or_property_service",
    "insurance_agency",
    "accounting_firm",
    "tax_service",
    "travel_service",
    "tour_operator",
    "personal_or_beauty_service",
    "nail_salon",
    "eyelash_service",
    "tattoo_and_piercing_parlor",
    "funeral_service",
    "pawn_shop",
    "junk_removal_service",
    "recycling_center",
    "shipping_and_mailing",
    "courier_and_delivery_service",
    "photography_store_and_service",
    "photographer",
    "event_photography",
    "bridal_shop",
    "rental_service",
    "car_rental_service",
    "equipment_rental",
    "tailor",
    "dry_cleaning",
    "locksmith",
    "security_service",
    "cleaning_service",
    "janitorial_service",
    "agricultural_service",
    "farming_equipment",
    "wholesale_store",
    "wholesaler",
    "distribution_service",
    "importer_exporter",
    "social_media_agency",
    "public_relations",
    "consulting_agency",
    "business_consulting",
    "management_consultant",
    "architectural_designer",
    "interior_design",
}

OVERTURE_HIGH_VALUE_KEYWORDS = (
    "hospital",
    "clinic",
    "outpatient",
    "pharmacy",
    "health",
    "school",
    "university",
    "college",
    "library",
    "mall",
    "shopping_center",
    "shopping_mall",
    "department_store",
    "market",
    "farmers_market",
    "government_office",
    "courthouse",
    "embassy",
    "police",
    "fire_station",
    "post_office",
    "museum",
    "landmark",
    "monument",
    "park",
    "zoo",
    "botanical_garden",
    "beach",
    "theme_park",
    "amusement_park",
    "stadium",
    "convention_center",
    "train_station",
    "subway_station",
    "bus_station",
    "transit_station",
    "airport",
    "ferry",
    "place_of_worship",
    "mosque",
    "church",
    "temple",
)

# Precompiled phrase boundary regexes
_ABBR_PHRASE_PATTERNS: List[Tuple[re.Pattern[str], str, re.Pattern[str], str]] = [
    (
        re.compile(rf"\b{re.escape(a)}\b"),
        b,
        re.compile(rf"\b{re.escape(b)}\b"),
        a,
    )
    for a, b in ABBR_PAIRS
    if " " in a or " " in b
]
_ABBR_WORD_MAP: Dict[str, List[str]] = collections.defaultdict(list)
for _a, _b in ABBR_PAIRS:
    if " " not in _a and " " not in _b:
        _ABBR_WORD_MAP[_a].append(_b)
        _ABBR_WORD_MAP[_b].append(_a)

# ---------------------------------------------------------------------------
# Normalization & alias helpers
# ---------------------------------------------------------------------------


def strip_diacritics(value: str) -> str:
    nfkd = unicodedata.normalize("NFKD", value)
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def normalize(value: str) -> str:
    """Match Rust/TS `normalize()` exactly: ASCII lowercase alphanumeric tokens."""
    ascii_text = strip_diacritics(value).lower()
    out: List[str] = []
    last_space = True
    for ch in ascii_text:
        if ("a" <= ch <= "z") or ("0" <= ch <= "9"):
            out.append(ch)
            last_space = False
        elif not last_space:
            out.append(" ")
            last_space = True
    return "".join(out).strip()


def clean_display_name(raw: str) -> str:
    s = _NON_ASCII_BAD_RE.sub(" ", raw or "")
    return re.sub(r"\s+", " ", s).strip()


def is_junk_name(raw: str, norm: str) -> bool:
    if not raw or not norm:
        return True
    if len(norm) < 2 or len(raw) > 120:
        return True
    if _NON_ALNUM_RE.match(raw):
        return True
    compact = norm.replace(" ", "")
    if _REPEAT_CHAR_RE.match(compact):
        return True
    if _URL_ONLY_RE.match(raw):
        return True
    if _PHONE_SPAM_RE.search(raw):
        return True
    if norm in _JUNK_EXACT:
        return True
    if compact.isdigit():
        return True
    if len(compact) <= 2 and not norm.isalpha():
        return True
    return False


def expand_aliases(norm_name: str, extra_names: Iterable[str], category_keywords: str) -> str:
    """Compact unique space-separated alias/keyword string for FTS5."""
    tokens: Set[str] = set()
    phrases: List[str] = []
    seen_phrases: Set[str] = set()

    def add_phrase(p: str) -> None:
        np = normalize(p)
        if not np or np == norm_name:
            return
        if np not in seen_phrases:
            seen_phrases.add(np)
            phrases.append(np)
        for tok in np.split(" "):
            if len(tok) >= 2:
                tokens.add(tok)

    for ex in extra_names:
        if ex:
            add_phrase(ex)

    words = norm_name.split(" ")
    name_words = set(words)
    for w in words:
        for alt in _ABBR_WORD_MAP.get(w, ()):
            tokens.add(alt)

    # Guarantee every RSUP/RSUD/RSU/RSUPN row also indexes `rs` (even non-hospital sub-entries).
    if any(w in name_words for w in ("rsup", "rsud", "rsu", "rsupn")):
        tokens.add("rs")

    for pat_a, b, pat_b, a in _ABBR_PHRASE_PATTERNS:
        if pat_a.search(norm_name):
            add_phrase(pat_a.sub(b, norm_name))
        if pat_b.search(norm_name):
            add_phrase(pat_b.sub(a, norm_name))

    for kw in category_keywords.split(" "):
        kw_n = kw.strip().lower()
        if kw_n and kw_n not in name_words:
            tokens.add(kw_n)

    out_parts: List[str] = list(phrases)
    covered: Set[str] = set(name_words)
    for ph in phrases:
        covered.update(ph.split(" "))
    for tok in sorted(tokens):
        if tok not in covered:
            out_parts.append(tok)
    return " ".join(out_parts)[:400].strip()


# ---------------------------------------------------------------------------
# Spatial admin index
# ---------------------------------------------------------------------------


@dataclass
class AdminPoly:
    name: str
    district: str
    geom: shapely.Geometry
    level: int


class JakartaSpatialIndex:
    def __init__(
        self,
        kota_polys: List[AdminPoly],
        kec_polys: List[AdminPoly],
        kel_polys: List[AdminPoly],
        kec_fallback: List[dict],
        bbox: Tuple[float, float, float, float],
    ) -> None:
        self.kota_polys = kota_polys
        self.kec_polys = kec_polys
        self.kel_polys = kel_polys
        self.kec_fallback = kec_fallback
        self.bbox = bbox

        self.kota_tree = STRtree([p.geom for p in kota_polys]) if kota_polys else None
        self.kec_tree = STRtree([p.geom for p in kec_polys]) if kec_polys else None
        self.kel_tree = STRtree([p.geom for p in kel_polys]) if kel_polys else None

        if kota_polys:
            shapely.prepare([p.geom for p in kota_polys])
        if kec_polys:
            shapely.prepare([p.geom for p in kec_polys])
        if kel_polys:
            shapely.prepare([p.geom for p in kel_polys])

    def lookup(self, lng: float, lat: float) -> Optional[Tuple[str, str]]:
        """Return `(district_en, sub_area)` if point lies in mainland DKI Jakarta, else None."""
        min_lng, min_lat, max_lng, max_lat = self.bbox
        if not (min_lng <= lng <= max_lng and min_lat <= lat <= max_lat):
            return None

        pt = Point(lng, lat)
        district: Optional[str] = None
        if self.kota_tree is not None:
            hits = self.kota_tree.query(pt, predicate="intersects")
            if len(hits) == 0:
                return None
            district = self.kota_polys[int(hits[0])].district
        else:
            best = self._nearest_kec(lng, lat)
            if best is None or best[2] > 4000.0:
                return None
            district = best[0]

        sub_area = ""
        if self.kel_tree is not None:
            hits = self.kel_tree.query(pt, predicate="intersects")
            if len(hits) > 0:
                sub_area = self.kel_polys[int(hits[0])].name
        if not sub_area and self.kec_tree is not None:
            hits = self.kec_tree.query(pt, predicate="intersects")
            if len(hits) > 0:
                sub_area = self.kec_polys[int(hits[0])].name
        if not sub_area:
            best = self._nearest_kec(lng, lat)
            if best is not None:
                sub_area = best[1]
        return district, sub_area

    def _nearest_kec(self, lng: float, lat: float) -> Optional[Tuple[str, str, float]]:
        best_dist = float("inf")
        best_pair: Optional[Tuple[str, str, float]] = None
        cos_lat = math.cos(math.radians(-6.2))
        for k in self.kec_fallback:
            dx = (lng - k["lng"]) * 111320.0 * cos_lat
            dy = (lat - k["lat"]) * 110540.0
            d = math.hypot(dx, dy)
            if d < best_dist:
                best_dist = d
                best_pair = (KOTA_ID_TO_EN[k["kota"]], k["name"], d)
        return best_pair


# ---------------------------------------------------------------------------
# Record model
# ---------------------------------------------------------------------------


@dataclass
class PlaceRecord:
    id: str
    name: str
    norm_name: str
    category: str
    district: str
    sub_area: str
    lat: float
    lng: float
    priority: int
    source: str
    extra_names: List[str] = field(default_factory=list)
    category_keywords: str = ""
    confidence: float = 0.8


# ---------------------------------------------------------------------------
# DuckDB C++ ST_ReadOSM extraction
# ---------------------------------------------------------------------------


def _new_duckdb(duckdb_tmp: str) -> duckdb.DuckDBPyConnection:
    os.makedirs(os.path.join(duckdb_tmp, "ext"), exist_ok=True)
    con = duckdb.connect()
    tmp_norm = duckdb_tmp.replace(os.sep, "/")
    con.execute(f"SET temp_directory = '{tmp_norm}'")
    con.execute(f"SET extension_directory = '{tmp_norm}/ext'")
    con.execute("SET memory_limit = '3GB';")
    con.execute("SET preserve_insertion_order = false;")
    return con


def extract_osm_parquets(
    osm_pbf: str,
    work_dir: str,
    bbox: Tuple[float, float, float, float],
    duckdb_tmp: str,
    pad_deg: float = 0.03,
) -> Dict[str, str]:
    os.makedirs(work_dir, exist_ok=True)
    min_lng, min_lat, max_lng, max_lat = bbox
    p_min_lng = min_lng - pad_deg
    p_min_lat = min_lat - pad_deg
    p_max_lng = max_lng + pad_deg
    p_max_lat = max_lat + pad_deg

    pbf_norm = osm_pbf.replace(os.sep, "/")
    nodes_pq = os.path.join(work_dir, "jkt_nodes.parquet").replace(os.sep, "/")
    rels_pq = os.path.join(work_dir, "jkt_rels.parquet").replace(os.sep, "/")
    ways_pq = os.path.join(work_dir, "jkt_ways.parquet").replace(os.sep, "/")
    cand_ways_pq = os.path.join(work_dir, "java_cand_ways.parquet").replace(os.sep, "/")

    con = _new_duckdb(duckdb_tmp)
    try:
        con.execute("LOAD spatial;")
    except Exception:
        con.execute("INSTALL spatial; LOAD spatial;")

    t0 = time.time()
    print(f"[OSM 1/3] Extracting padded Jakarta bbox nodes from {osm_pbf} via DuckDB ST_ReadOSM...", flush=True)
    con.execute(
        f"""
        COPY (
          SELECT id, lat, lon, tags
          FROM ST_ReadOSM('{pbf_norm}')
          WHERE kind = 'node'
            AND lon >= {p_min_lng} AND lon <= {p_max_lng}
            AND lat >= {p_min_lat} AND lat <= {p_max_lat}
        ) TO '{nodes_pq}' (FORMAT PARQUET, COMPRESSION ZSTD);
        """
    )
    print(f"  Nodes done in {time.time() - t0:.1f}s", flush=True)

    t1 = time.time()
    print("[OSM 2/3] Extracting admin (level 5/6/7/8) & named multipolygon relations...", flush=True)
    con.execute(
        f"""
        COPY (
          SELECT id, tags, refs, ref_roles, ref_types
          FROM ST_ReadOSM('{pbf_norm}')
          WHERE kind = 'relation'
            AND (
              (tags['boundary'] = 'administrative' AND tags['admin_level'] IN ('5','6','7','8'))
              OR (tags['type'] = 'multipolygon' AND tags['name'] IS NOT NULL)
            )
        ) TO '{rels_pq}' (FORMAT PARQUET, COMPRESSION ZSTD);
        """
    )
    print(f"  Relations done in {time.time() - t1:.1f}s", flush=True)

    t2 = time.time()
    print("[OSM 3/3] Extracting Jakarta named highway/POI & relation-member ways...", flush=True)
    con.execute(
        f"""
        CREATE TEMP TABLE rel_way_ids AS
        SELECT DISTINCT ref_id AS wid
        FROM (
          SELECT UNNEST(refs) AS ref_id, UNNEST(ref_types) AS rtype
          FROM read_parquet('{rels_pq}')
        )
        WHERE rtype = 'way';
        """
    )
    con.execute(
        f"""
        COPY (
          SELECT w.id, w.tags, w.refs
          FROM ST_ReadOSM('{pbf_norm}') w
          LEFT JOIN rel_way_ids rw ON rw.wid = w.id
          WHERE w.kind = 'way'
            AND (
              rw.wid IS NOT NULL
              OR (
                w.tags['name'] IS NOT NULL
                AND (
                  w.tags['highway'] IS NOT NULL
                  OR w.tags['amenity'] IS NOT NULL
                  OR w.tags['shop'] IS NOT NULL
                  OR w.tags['building'] IS NOT NULL
                  OR w.tags['office'] IS NOT NULL
                  OR w.tags['leisure'] IS NOT NULL
                  OR w.tags['tourism'] IS NOT NULL
                  OR w.tags['healthcare'] IS NOT NULL
                  OR w.tags['historic'] IS NOT NULL
                  OR w.tags['aeroway'] IS NOT NULL
                  OR w.tags['railway'] IS NOT NULL
                  OR w.tags['public_transport'] IS NOT NULL
                  OR w.tags['place'] IS NOT NULL
                )
              )
            )
        ) TO '{cand_ways_pq}' (FORMAT PARQUET, COMPRESSION ZSTD);
        """
    )
    con.execute(
        f"""
        CREATE TEMP TABLE jkt_node_coords AS
        SELECT id, lat, lon FROM read_parquet('{nodes_pq}');
        """
    )
    con.execute(
        f"""
        COPY (
          SELECT w.id, w.tags, w.refs,
                 n0.lat AS mid_lat, n0.lon AS mid_lon,
                 n1.lat AS start_lat, n1.lon AS start_lon,
                 n2.lat AS end_lat, n2.lon AS end_lon
          FROM read_parquet('{cand_ways_pq}') w
          LEFT JOIN jkt_node_coords n0 ON n0.id = w.refs[(len(w.refs) + 1) // 2]
          LEFT JOIN jkt_node_coords n1 ON n1.id = w.refs[1]
          LEFT JOIN jkt_node_coords n2 ON n2.id = w.refs[-1]
          WHERE n0.id IS NOT NULL OR n1.id IS NOT NULL OR n2.id IS NOT NULL
        ) TO '{ways_pq}' (FORMAT PARQUET, COMPRESSION ZSTD);
        """
    )
    n_ways = con.execute(f"SELECT count(*) FROM read_parquet('{ways_pq}')").fetchone()[0]
    print(f"  Kept {n_ways:,} Jakarta ways in {time.time() - t2:.1f}s", flush=True)
    con.close()
    return {"nodes": nodes_pq, "rels": rels_pq, "ways": ways_pq}


# ---------------------------------------------------------------------------
# OSM tag classification
# ---------------------------------------------------------------------------


def _extract_osm_extra_names(tags: Dict[str, str]) -> List[str]:
    extras: List[str] = []
    for k in ("name:en", "name:id", "alt_name", "short_name", "official_name", "loc_name", "old_name"):
        v = tags.get(k)
        if v:
            for part in v.split(";"):
                p = clean_display_name(part)
                if p:
                    extras.append(p)
    return extras


def _classify_osm_poi(tags: Dict[str, str], name_norm: str) -> Optional[Tuple[str, int, str]]:
    amenity = (tags.get("amenity") or "").lower()
    shop = (tags.get("shop") or "").lower()
    building = (tags.get("building") or "").lower()
    office = (tags.get("office") or "").lower()
    leisure = (tags.get("leisure") or "").lower()
    tourism = (tags.get("tourism") or "").lower()
    healthcare = (tags.get("healthcare") or "").lower()
    historic = (tags.get("historic") or "").lower()
    aeroway = (tags.get("aeroway") or "").lower()
    railway = (tags.get("railway") or "").lower()
    pt = (tags.get("public_transport") or "").lower()
    place = (tags.get("place") or "").lower()

    if pt in {"stop_position", "platform"} and railway not in {"station", "halt"} and amenity != "bus_station":
        return None
    if amenity == "bus_station":
        return ("station", 70, "terminal bus station stasiun transjakarta")
    if railway in {"station", "halt", "subway_entrance"}:
        if railway == "subway_entrance":
            return ("station", 60, "mrt station stasiun entrance pintu")
        return ("station", 72, "station stasiun krl mrt lrt train kereta")
    if aeroway in {"aerodrome", "terminal"}:
        return ("station", 74, "airport bandara terminal")
    if amenity == "ferry_terminal":
        return ("station", 66, "ferry pelabuhan dermaga port")

    if place == "suburb":
        return ("neighborhood", 68, "neighborhood kawasan area suburb")
    if place in {"neighbourhood", "quarter", "locality", "village", "hamlet"}:
        return ("neighborhood", 62, "neighborhood kawasan kampung area")
    if place == "square":
        return ("landmark", 66, "square alun taman plaza")

    if shop in {"mall", "department_store"}:
        return ("mall", 74, "mall mal plaza shopping pusat perbelanjaan")

    if amenity in {"university", "college"}:
        return ("campus", 74, "campus kampus university universitas kuliah")

    if amenity == "hospital" or healthcare == "hospital":
        return ("landmark", 74, "hospital rumah sakit rs rsud rsup")

    if tourism in {"museum", "zoo", "theme_park", "attraction", "aquarium"}:
        prio = 74 if tourism in {"museum", "zoo", "theme_park", "aquarium"} else 66
        kw_map = {
            "museum": "museum landmark wisata",
            "zoo": "zoo kebun binatang ragunan wisata",
            "theme_park": "theme park taman hiburan wisata",
            "attraction": "landmark attraction wisata",
            "aquarium": "aquarium wisata landmark",
        }
        return ("landmark", prio, kw_map[tourism])
    if historic in {"monument", "memorial", "heritage", "castle", "fort", "archaeological_site"}:
        return ("landmark", 72 if historic in {"monument", "memorial"} else 64, "monument monumen historic landmark sejarah")
    if leisure == "stadium":
        return ("landmark", 72, "stadium stadion sport olahraga")
    if amenity in {"arts_centre", "theatre", "cinema", "community_centre", "events_venue", "convention_centre"}:
        prio = 66 if amenity in {"theatre", "cinema", "arts_centre", "convention_centre"} else 58
        kw = {
            "cinema": "cinema bioskop film",
            "theatre": "theatre teater seni",
            "arts_centre": "arts seni budaya",
            "convention_centre": "convention hall gedung acara",
            "events_venue": "event venue gedung",
            "community_centre": "community balai warga gor",
        }[amenity]
        return ("landmark" if prio >= 66 else "poi", prio, kw)

    if amenity in {"school", "kindergarten"}:
        return ("poi", 62 if amenity == "school" else 52, "school sekolah pendidikan")
    if amenity == "library":
        return ("poi", 60, "library perpustakaan")

    if amenity in {"townhall", "courthouse", "embassy", "police", "fire_station", "post_office"} or office == "government":
        kw = {
            "townhall": "government pemerintah balai kota kantor",
            "courthouse": "court pengadilan government pemerintah",
            "embassy": "embassy kedutaan besar kbri",
            "police": "police polisi polsek polres polda",
            "fire_station": "fire damkar pemadam kebakaran",
            "post_office": "post office kantor pos",
        }.get(amenity, "government pemerintah kantor dinas kementerian")
        return ("office", 66 if amenity in {"townhall", "embassy"} else 62, kw)

    if office:
        return ("office", 60, "office kantor gedung")
    if building in {"office", "commercial", "government", "civic", "public"}:
        return ("office", 60, "office kantor gedung menara")
    if building in {"apartments", "dormitory", "condominium"}:
        return ("poi", 62, "apartment apartemen residen hunian")
    if building == "hotel" or tourism in {"hotel", "hostel", "guest_house", "motel", "apartment"}:
        return ("poi", 62 if tourism == "hotel" or building == "hotel" else 54, "hotel penginapan lodging")
    if building == "hospital":
        return ("landmark", 72, "hospital rumah sakit rs")
    if building == "university":
        return ("campus", 72, "campus kampus university universitas")
    if building == "school":
        return ("poi", 60, "school sekolah")
    if building == "retail":
        return ("poi", 52, "store toko retail ruko")

    if amenity in {"clinic", "doctors", "dentist"} or healthcare in {"clinic", "doctor", "dentist", "centre"}:
        return ("poi", 56, "clinic klinik puskesmas kesehatan dokter")
    if amenity == "pharmacy" or healthcare == "pharmacy":
        return ("poi", 54, "pharmacy apotek apotik obat")

    if amenity == "marketplace":
        return ("poi", 64, "market pasar tradisional")
    if shop in {"supermarket", "convenience", "greengrocer", "department_store", "wholesale"}:
        kw = "supermarket pasar swalayan belanja" if shop == "supermarket" else "minimarket convenience toko"
        return ("poi", 56 if shop == "supermarket" else 48, kw)

    if leisure in {"park", "garden", "nature_reserve", "sports_centre", "fitness_centre", "swimming_pool", "golf_course"}:
        prio = 62 if leisure in {"park", "sports_centre", "nature_reserve", "golf_course"} else 52
        kw = {
            "park": "park taman rptra ruang terbuka",
            "garden": "garden taman",
            "nature_reserve": "nature hutan taman wisata",
            "sports_centre": "sport olahraga gor arena",
            "fitness_centre": "gym fitness olahraga",
            "swimming_pool": "pool kolam renang",
            "golf_course": "golf lapangan",
        }[leisure]
        return ("poi", prio, kw)

    if amenity == "place_of_worship":
        rel = (tags.get("religion") or "").lower()
        if rel == "muslim" or "masjid" in name_norm or "mush" in name_norm:
            prio = 68 if ("istiqlal" in name_norm or "raya" in name_norm or "agung" in name_norm) else 54
            return ("poi", prio, "mosque masjid mushola islam worship")
        if rel == "christian" or "gereja" in name_norm or "katedral" in name_norm:
            prio = 68 if "katedral" in name_norm else 54
            return ("poi", prio, "church gereja christian catholic worship")
        if rel == "buddhist" or "vihara" in name_norm:
            return ("poi", 54, "temple vihara buddha worship")
        if rel == "hindu" or "pura" in name_norm:
            return ("poi", 54, "temple pura hindu worship")
        return ("poi", 52, "worship ibadah")

    if amenity in {"cafe", "coffee_shop"}:
        return ("poi", 50, "cafe kafe kopi coffee nongkrong")
    if amenity in {"restaurant", "food_court", "fast_food", "bar", "pub", "ice_cream"}:
        kw = {
            "restaurant": "restaurant restoran rumah makan warung kuliner",
            "food_court": "food court pujasera makan",
            "fast_food": "fast food restoran cepat saji makan",
            "bar": "bar lounge cafe",
            "pub": "pub bar lounge",
            "ice_cream": "ice cream es krim dessert",
        }[amenity]
        return ("poi", 48, kw)

    if amenity == "bank":
        return ("poi", 52, "bank keuangan")
    if amenity == "atm":
        return ("poi", 40, "atm bank tunai")
    if amenity == "fuel":
        return ("poi", 52, "spbu pom bensin fuel gas station pertamina shell")
    if amenity == "charging_station":
        return ("poi", 48, "spklu ev charging listrik")
    if amenity == "parking":
        return ("poi", 42, "parking parkir")
    if amenity == "coworking_space":
        return ("office", 58, "coworking kerja kantor office")

    if shop:
        kw = "shop toko belanja"
        if shop == "bakery":
            kw = "bakery roti kue"
        elif shop in {"books", "stationery"}:
            kw = "book buku toko buku"
        elif shop in {"electronics", "computer", "mobile_phone"}:
            kw = "electronics elektronik gadget hp"
        elif shop in {"clothes", "fashion", "shoes", "bag"}:
            kw = "fashion pakaian baju toko"
        elif shop in {"hardware", "doityourself", "furniture"}:
            kw = "hardware bangunan furniture mebel"
        elif shop in {"chemist", "cosmetics", "beauty", "hairdresser"}:
            kw = "beauty salon kecantikan toko"
        elif shop == "optician":
            kw = "optic optik kacamata"
        elif shop in {"car", "motorcycle"}:
            kw = "dealer showroom otomotif"
        elif shop == "laundry":
            kw = "laundry cuci"
        elif shop == "pet":
            kw = "pet shop hewan"
        return ("poi", 46, kw)

    if building and building not in {
        "yes",
        "house",
        "residential",
        "detached",
        "terrace",
        "shed",
        "garage",
        "roof",
        "hut",
        "kiosk",
        "warehouse",
        "industrial",
        "construction",
    }:
        if any(k in name_norm for k in ("apartemen", "apartment", "residence", "tower")):
            return ("poi", 60, "apartment apartemen hunian tower")
        if any(k in name_norm for k in ("menara", "gedung", "wisma", "graha")):
            return ("office", 58, "building gedung office kantor")
        return ("poi", 50, "building gedung")

    if building == "yes":
        notable = (
            "menara ",
            "gedung ",
            "wisma ",
            "graha ",
            "apartemen ",
            "apartment ",
            "tower ",
            "mall ",
            "plaza ",
            "pasar ",
            "masjid ",
            "gereja ",
            "vihara ",
            "pura ",
            "rs ",
            "rsud ",
            "rsup ",
            "rumah sakit ",
            "klinik ",
            "puskesmas ",
            "sman ",
            "smpn ",
            "smkn ",
            "sdn ",
            "sd negeri ",
            "sd islam ",
            "sdit ",
            "sma ",
            "smp ",
            "smk ",
            "universitas ",
            "institut ",
            "sekolah ",
            "kantor ",
            "hotel ",
            "stasiun ",
            "terminal ",
        )
        if name_norm.startswith(notable):
            return ("poi", 56, "building gedung")

    return None


# ---------------------------------------------------------------------------
# Assemble OSM polygons, streets, POIs from extracted Parquets
# ---------------------------------------------------------------------------


def _build_way_linestrings(
    con: duckdb.DuckDBPyConnection,
    nodes_pq: str,
    ways_pq: str,
    way_ids: Set[int],
) -> Dict[int, LineString]:
    if not way_ids:
        return {}
    con.execute("CREATE OR REPLACE TEMP TABLE target_wids (wid BIGINT);")
    con.executemany("INSERT INTO target_wids VALUES (?);", [(int(w),) for w in way_ids])
    rows = con.execute(
        f"""
        WITH expanded AS (
          SELECT w.id AS wid, UNNEST(w.refs) AS nid, generate_subscripts(w.refs, 1) AS pos
          FROM read_parquet('{ways_pq}') w
          INNER JOIN target_wids t ON t.wid = w.id
        )
        SELECT e.wid, e.pos, n.lon, n.lat
        FROM expanded e
        INNER JOIN read_parquet('{nodes_pq}') n ON n.id = e.nid
        ORDER BY e.wid, e.pos
        """
    ).fetchall()
    coords_by_wid: Dict[int, List[Tuple[float, float]]] = collections.defaultdict(list)
    for wid, _pos, lon, lat in rows:
        coords_by_wid[int(wid)].append((float(lon), float(lat)))
    lines: Dict[int, LineString] = {}
    for wid, pts in coords_by_wid.items():
        if len(pts) >= 2:
            try:
                lines[wid] = LineString(pts)
            except Exception:
                pass
    return lines


def _assemble_rel_polygon(
    refs: Sequence[int],
    ref_roles: Sequence[str],
    ref_types: Sequence[str],
    way_lines: Dict[int, LineString],
) -> Optional[shapely.Geometry]:
    outers: List[LineString] = []
    inners: List[LineString] = []
    for ref_id, role, rtype in zip(refs, ref_roles, ref_types):
        if rtype != "way":
            continue
        ls = way_lines.get(int(ref_id))
        if ls is None:
            continue
        if role == "inner":
            inners.append(ls)
        else:
            outers.append(ls)
    if not outers:
        return None
    try:
        outer_polys = list(polygonize(unary_union(outers)))
        if not outer_polys:
            return None
        geom = unary_union(outer_polys)
        if inners:
            inner_polys = list(polygonize(unary_union(inners)))
            if inner_polys:
                geom = geom.difference(unary_union(inner_polys))
        if geom.is_empty:
            return None
        if not geom.is_valid:
            geom = shapely.make_valid(geom)
        return geom
    except Exception:
        return None


def _tags_list_to_dict(raw_tags) -> Dict[str, str]:
    if raw_tags is None:
        return {}
    if isinstance(raw_tags, dict):
        return raw_tags
    # DuckDB Python returns dict for MAP(VARCHAR, VARCHAR), but handle list-of-tuples just in case
    return dict(raw_tags)


def load_osm_records(
    parquets: Dict[str, str],
    kecamatan_json_path: str,
    bbox: Tuple[float, float, float, float],
    duckdb_tmp: str,
) -> Tuple[JakartaSpatialIndex, List[PlaceRecord], List[PlaceRecord], List[PlaceRecord]]:
    t0 = time.time()
    with open(kecamatan_json_path, "r", encoding="utf-8") as fh:
        kec_data = json.load(fh)
    mainland_kec = [k for k in kec_data["kecamatan"] if not k.get("isIsland")]

    nodes_pq = parquets["nodes"]
    rels_pq = parquets["rels"]
    ways_pq = parquets["ways"]

    con = _new_duckdb(duckdb_tmp)

    print("[OSM Parse] Assembling mainland DKI Jakarta admin polygons & multipolygons...", flush=True)
    # 1. Fetch candidate relations touching Jakarta ways
    jakarta_way_set: Set[int] = {
        int(r[0]) for r in con.execute(f"SELECT id FROM read_parquet('{ways_pq}')").fetchall()
    }
    raw_rels = con.execute(f"SELECT id, tags, refs, ref_roles, ref_types FROM read_parquet('{rels_pq}')").fetchall()

    candidate_rels = []
    needed_wids: Set[int] = set()
    for rid, tags_raw, refs, roles, rtypes in raw_rels:
        tags = _tags_list_to_dict(tags_raw)
        if not refs or not rtypes:
            continue
        # Only keep relations with at least one member way in padded Jakarta bbox
        way_refs = [int(rf) for rf, rt in zip(refs, rtypes) if rt == "way"]
        if not any(w in jakarta_way_set for w in way_refs):
            continue
        name = clean_display_name(tags.get("name") or "")
        if "kepulauan seribu" in name.lower():
            continue
        candidate_rels.append((int(rid), tags, refs, roles or [""] * len(refs), rtypes))
        needed_wids.update(way_refs)

    way_lines = _build_way_linestrings(con, nodes_pq, ways_pq, needed_wids)

    kota_polys: List[AdminPoly] = []
    kec_polys: List[AdminPoly] = []
    kel_polys: List[AdminPoly] = []
    mp_pois: List[Tuple[int, Dict[str, str], float, float]] = []

    for rid, tags, refs, roles, rtypes in candidate_rels:
        name = clean_display_name(tags.get("name") or "")
        if not name:
            continue
        if tags.get("boundary") == "administrative":
            lvl_s = tags.get("admin_level") or ""
            if lvl_s not in {"5", "6", "7", "8"}:
                continue
            geom = _assemble_rel_polygon(refs, roles, rtypes, way_lines)
            if geom is None:
                continue
            lvl = int(lvl_s)
            if lvl == 5:
                dist = OSM_KOTA_NAME_TO_EN.get(name.lower())
                if dist:
                    kota_polys.append(AdminPoly(name=dist, district=dist, geom=geom, level=5))
            elif lvl == 6:
                kec_polys.append(AdminPoly(name=_KEC_PREFIX_RE.sub("", name).strip(), district="", geom=geom, level=6))
            elif lvl in {7, 8}:
                kel_polys.append(AdminPoly(name=_KEL_PREFIX_RE.sub("", name).strip(), district="", geom=geom, level=lvl))
        elif tags.get("type") == "multipolygon":
            nn = normalize(name)
            if is_junk_name(name, nn):
                continue
            if _classify_osm_poi(tags, nn) is None:
                continue
            geom = _assemble_rel_polygon(refs, roles, rtypes, way_lines)
            if geom is not None:
                rp = geom.representative_point()
                mp_pois.append((rid, tags, float(rp.x), float(rp.y)))

    # Keep largest polygon per kota
    kota_best: Dict[str, AdminPoly] = {}
    for kp in kota_polys:
        prev = kota_best.get(kp.district)
        if prev is None or kp.geom.area > prev.geom.area:
            kota_best[kp.district] = kp
    kota_polys = list(kota_best.values())

    tmp_kota_tree = STRtree([p.geom for p in kota_polys]) if kota_polys else None
    if tmp_kota_tree is not None:
        kec_polys_f: List[AdminPoly] = []
        for p in kec_polys:
            hits = tmp_kota_tree.query(p.geom.representative_point(), predicate="intersects")
            if len(hits) > 0:
                p.district = kota_polys[int(hits[0])].district
                kec_polys_f.append(p)
        kec_polys = kec_polys_f

        kel_polys_f: List[AdminPoly] = []
        for p in kel_polys:
            hits = tmp_kota_tree.query(p.geom.representative_point(), predicate="intersects")
            if len(hits) > 0:
                p.district = kota_polys[int(hits[0])].district
                kel_polys_f.append(p)
        kel_polys = kel_polys_f

    print(
        f"  Polygons: {len(kota_polys)} kota, {len(kec_polys)} kecamatan, "
        f"{len(kel_polys)} kelurahan (lvl 7/8), {len(mp_pois):,} multipolygon POIs ({time.time() - t0:.1f}s)",
        flush=True,
    )
    spatial = JakartaSpatialIndex(kota_polys, kec_polys, kel_polys, mainland_kec, bbox)

    # Admin records: 42 canonical mainland kecamatan + deduplicated kelurahan
    admin_records: List[PlaceRecord] = []
    kec_norms: Set[str] = set()
    for k in mainland_kec:
        district = KOTA_ID_TO_EN[k["kota"]]
        kn = normalize(k["name"])
        kec_norms.add(kn)
        extras = [f"Kecamatan {k['name']}", f"Kec. {k['name']}"] + list(k.get("aliases") or [])
        admin_records.append(
            PlaceRecord(
                id=f"kec-{k['id']}",
                name=k["name"],
                norm_name=kn,
                category="kecamatan",
                district=district,
                sub_area=k["name"],
                lat=round(float(k["lat"]), 6),
                lng=round(float(k["lng"]), 6),
                priority=82,
                source="osm",
                extra_names=extras,
                category_keywords="kecamatan district",
                confidence=1.0,
            )
        )

    # Prefer admin_level=7 over 8 when deduping
    seen_kel: Set[Tuple[str, str]] = set()
    for kp in sorted(kel_polys, key=lambda x: (x.level, x.name)):
        nn = normalize(kp.name)
        if not nn or is_junk_name(kp.name, nn):
            continue
        key = (nn, kp.district)
        if key in seen_kel:
            continue
        seen_kel.add(key)
        rp = kp.geom.representative_point()
        display_name = f"Kelurahan {kp.name}" if nn in kec_norms else kp.name
        slug = re.sub(r"[^a-z0-9]+", "-", nn).strip("-")
        dist_slug = kp.district.split(" ")[0].lower()
        admin_records.append(
            PlaceRecord(
                id=f"kel-{dist_slug}-{slug}",
                name=display_name,
                norm_name=normalize(display_name),
                category="kelurahan",
                district=kp.district,
                sub_area=kp.name,
                lat=round(float(rp.y), 6),
                lng=round(float(rp.x), 6),
                priority=78,
                source="osm",
                extra_names=[kp.name, f"Kelurahan {kp.name}", f"Kel. {kp.name}"],
                category_keywords="kelurahan urban village subdistrict",
                confidence=1.0,
            )
        )

    # 2. Tagged nodes inside bbox
    t1 = time.time()
    poi_records: List[PlaceRecord] = []
    for rid, tags, lon, lat in mp_pois:
        name = clean_display_name(tags.get("name") or "")
        nn = normalize(name)
        cls = _classify_osm_poi(tags, nn)
        if cls is None:
            continue
        loc = spatial.lookup(lon, lat)
        if loc is None:
            continue
        district, sub_area = loc
        cat, prio, kw = cls
        if cat in {"mall", "campus", "landmark"} and prio < 75:
            prio += 1
        poi_records.append(
            PlaceRecord(
                id=f"osm-r-{rid}",
                name=name,
                norm_name=nn,
                category=cat,
                district=district,
                sub_area=sub_area,
                lat=round(lat, 6),
                lng=round(lon, 6),
                priority=prio,
                source="osm",
                extra_names=_extract_osm_extra_names(tags),
                category_keywords=kw,
                confidence=0.95,
            )
        )

    node_rows = con.execute(
        f"""
        SELECT id, lat, lon, tags
        FROM read_parquet('{nodes_pq}')
        WHERE cardinality(tags) > 0
          AND lon >= {bbox[0]} AND lon <= {bbox[2]}
          AND lat >= {bbox[1]} AND lat <= {bbox[3]}
          AND (tags['name'] IS NOT NULL OR tags['name:id'] IS NOT NULL OR tags['name:en'] IS NOT NULL)
        """
    ).fetchall()
    for nid, lat, lon, tags_raw in node_rows:
        tags = _tags_list_to_dict(tags_raw)
        name = clean_display_name(tags.get("name") or tags.get("name:id") or tags.get("name:en") or "")
        nn = normalize(name)
        if is_junk_name(name, nn):
            continue
        cls = _classify_osm_poi(tags, nn)
        if cls is None:
            continue
        loc = spatial.lookup(float(lon), float(lat))
        if loc is None:
            continue
        district, sub_area = loc
        cat, prio, kw = cls
        poi_records.append(
            PlaceRecord(
                id=f"osm-n-{nid}",
                name=name,
                norm_name=nn,
                category=cat,
                district=district,
                sub_area=sub_area,
                lat=round(float(lat), 6),
                lng=round(float(lon), 6),
                priority=prio,
                source="osm",
                extra_names=_extract_osm_extra_names(tags),
                category_keywords=kw,
                confidence=0.9,
            )
        )

    # 3. Named ways (highways + closed-way building/POI footprints)
    way_rows = con.execute(
        f"""
        SELECT id, tags, mid_lat, mid_lon, start_lat, start_lon, end_lat, end_lon,
               (refs[1] = refs[-1] AND len(refs) >= 4) AS is_closed
        FROM read_parquet('{ways_pq}')
        WHERE tags['name'] IS NOT NULL OR tags['name:id'] IS NOT NULL OR tags['name:en'] IS NOT NULL
        """
    ).fetchall()

    street_groups: Dict[Tuple[str, ...], List[Tuple[str, float, float, str, int, List[str]]]] = (
        collections.defaultdict(list)
    )
    for wid, tags_raw, mid_lat, mid_lon, start_lat, start_lon, end_lat, end_lon, is_closed in way_rows:
        tags = _tags_list_to_dict(tags_raw)
        name = clean_display_name(tags.get("name") or tags.get("name:id") or tags.get("name:en") or "")
        nn = normalize(name)
        if is_junk_name(name, nn):
            continue

        lat = mid_lat if mid_lat is not None else start_lat
        lon = mid_lon if mid_lon is not None else start_lon
        if lat is None or lon is None:
            continue
        lat_f = float(lat)
        lon_f = float(lon)

        hw = (tags.get("highway") or "").lower()
        if hw in HIGHWAY_ALLOWED:
            loc = spatial.lookup(lon_f, lat_f)
            if loc is None:
                continue
            district, sub_area = loc
            is_alley = bool(_ALLEY_PREFIX_RE.match(name)) or (
                hw in {"service", "living_street"} and (nn.startswith("gg ") or nn.startswith("gang "))
            )
            if is_alley:
                prio = 26
                key: Tuple[str, ...] = ("alley", nn, district, sub_area)
            else:
                prio = 44 if hw in HIGHWAY_MAJOR else 40
                if any(k in nn for k in MAJOR_STREET_KEYWORDS):
                    prio = 46
                key = ("street", nn, district)
            street_groups[key].append((name, lat_f, lon_f, sub_area, prio, _extract_osm_extra_names(tags)))
            continue

        # Closed-way / area POI footprint (estimate centroid from start/mid/end points)
        if is_closed or any(k in tags for k in ("amenity", "shop", "building", "office", "leisure", "tourism", "healthcare", "historic", "aeroway")):
            cls = _classify_osm_poi(tags, nn)
            if cls is None:
                continue
            if is_closed and start_lat is not None and mid_lat is not None:
                lat_f = (float(start_lat) + float(mid_lat)) * 0.5
                lon_f = (float(start_lon) + float(mid_lon)) * 0.5
            loc = spatial.lookup(lon_f, lat_f)
            if loc is None:
                continue
            district, sub_area = loc
            cat, prio, kw = cls
            if cat in {"mall", "campus", "landmark"} and prio < 75:
                prio += 1
            poi_records.append(
                PlaceRecord(
                    id=f"osm-w-{wid}",
                    name=name,
                    norm_name=nn,
                    category=cat,
                    district=district,
                    sub_area=sub_area,
                    lat=round(lat_f, 6),
                    lng=round(lon_f, 6),
                    priority=prio,
                    source="osm",
                    extra_names=_extract_osm_extra_names(tags),
                    category_keywords=kw,
                    confidence=0.95 if is_closed else 0.9,
                )
            )

    con.close()

    # Collapse multi-segment streets/alleys to one representative point on the road
    street_records: List[PlaceRecord] = []
    for key, segs in street_groups.items():
        kind = key[0]
        nn = key[1]
        district = key[2]
        lats = sorted(s[1] for s in segs)
        lngs = sorted(s[2] for s in segs)
        med_lat = lats[len(lats) // 2]
        med_lng = lngs[len(lngs) // 2]
        best = min(segs, key=lambda s: (s[1] - med_lat) ** 2 + (s[2] - med_lng) ** 2)
        name_counts = collections.Counter(s[0] for s in segs)
        best_name = max(name_counts.keys(), key=lambda nm: (name_counts[nm], len(nm)))
        best_prio = max(s[4] for s in segs)
        if kind == "street" and len(segs) >= 12:
            best_prio = min(48, best_prio + 2)
        extras: List[str] = []
        seen_e: Set[str] = set()
        for s in segs:
            for ex in s[5]:
                if ex not in seen_e:
                    seen_e.add(ex)
                    extras.append(ex)
        sub_area = key[3] if kind == "alley" else best[3]
        slug = re.sub(
            r"[^a-z0-9]+",
            "-",
            f"{district.split(' ')[0].lower()}-{sub_area.lower() if kind == 'alley' else ''}-{nn}",
        ).strip("-")
        digest = hashlib.blake2b(repr(key).encode(), digest_size=4).hexdigest()
        street_records.append(
            PlaceRecord(
                id=f"osm-{kind}-{slug[:64]}-{digest}",
                name=best_name,
                norm_name=nn,
                category=kind,
                district=district,
                sub_area=sub_area,
                lat=round(best[1], 6),
                lng=round(best[2], 6),
                priority=best_prio,
                source="osm",
                extra_names=extras,
                category_keywords="gang gg alley" if kind == "alley" else "jalan jl jln street road",
                confidence=0.9,
            )
        )

    print(
        f"  Parsed {len(admin_records):,} admin, {len(street_records):,} unique streets/alleys, "
        f"{len(poi_records):,} raw OSM POIs in {time.time() - t1:.1f}s",
        flush=True,
    )
    return spatial, admin_records, street_records, poi_records


# ---------------------------------------------------------------------------
# Geo-hygiene filters (Overture-only outside cities, canonical consistency,
# and retail/kiosk/in-hub amenity de-prioritization)
# ---------------------------------------------------------------------------

_DKI_SAFE_LANDMARK_RE = re.compile(
    r"\b(halim\s+perdana\s*kusuma|kampung\s+rambutan)\b"
)

# Real Jakarta arterial road / street phrases that legitimately mention Bogor/Bekasi/Ciputat.
_JKT_SAFE_ARTERIAL_RE = re.compile(
    r"\b("
    r"(?:jl|jln|jalan|gg|gang)\s+raya\s+bogor"
    r"|(?<!kebun\s)(?<!danau\s)raya\s+bogor"
    r"|bogor\s+raya"
    r"|(?:jl|jln|jalan|gg|gang)\s+raya\s+bekasi"
    r"|raya\s+bekasi"
    r"|bekasi\s+raya"
    r"|bekasi\s+(?:timur|barat)\s+raya"
    r"|(?:jl|jln|jalan|gg|gang)\s+bekasi\s+(?:timur|barat)"
    r"|ciputat\s+raya"
    r"|pondok\s+cabe\s+raya"
    r")\b"
)

# Outside-Jakarta landmarks checked BEFORE stripping arterial phrases (e.g. `kebun raya bogor`).
_OUTSIDE_LANDMARK_PRE_RE = re.compile(
    r"\b(kebun\s+raya\s+bogor|danau\s+bogor\s+raya|taman\s+safari|botani\s+square)\b"
)

# Outside-Jakarta airports (CGK/Soetta is in Banten, never mainland DKI Jakarta).
_OUTSIDE_AIRPORT_RE = re.compile(
    r"\b("
    r"soetta"
    r"|soekarno\s+hat+a+"
    r"|bandara\b.*\bcengkareng"
    r"|cengkareng\b.*\bbandara"
    r"|airport\b.*\bcengkareng"
    r"|cengkareng\b.*\bairport"
    r"|cgk\b.*\b(?:airport|bandara|terminal)"
    r"|(?:airport|bandara)\b.*\bcgk"
    r"|terminal\s+[123]\s*[a-f]?\b.*\b(?:soetta|soekarno|cengkareng|airport|bandara)"
    r")\b"
)

# Outside-Jakarta satellite cities/towns (checked after stripping _JKT_SAFE_ARTERIAL_RE).
_OUTSIDE_CITY_HARD_RE = re.compile(
    r"\b("
    r"depok|itcdepok|ui\s+depok|universitas\s+indonesia\s+depok"
    r"|tangerang|tangsel|karawaci|lippo\s+karawaci"
    r"|alam\s+sutera|alam\s+sutra"
    r"|serpong|gading\s+serpong|bsd\s+city|bsd"
    r"|citra\s+raya|pamulang|ciputat|pondok\s+cabe|sawangan"
    r"|bekasi|summarecon\s+bekasi|cikarang|lippo\s+cikarang|jababeka|meikarta|cibitung|tambun|jatiasih"
    r"|sentul|cibinong|cisarua|rancamaya|ciapus|dramaga|parung|cileungsi|gunung\s+putri"
    r"|ciomas|puncak\s+bogor|puncak\s+cisarua|botani\s+square|kebun\s+raya\s+bogor|taman\s+safari"
    r"|margonda|cinere|pik\s*2"
    r")\b"
)

_BOGOR_TOKEN_RE = re.compile(r"\bbogor\b")
_BOGOR_FOOD_RE = re.compile(
    r"\b(soto|sotomie|sop|bakso|baso|mie|mi|sate|asinan|laksa|toge|roti|bolu|talas|buntut|warung|kedai|martabak|bubur|nasi|pecel|cimol|cireng|gado|ketoprak|kantin|depot|kuliner)\b"
)
_BOGOR_NON_FOOD_RE = re.compile(
    r"\b(stasiun|station|krl|commuter|terminal|hotel|resort|villa|samsat|imigrasi|pemda"
    r"|rs|rsud|rsup|rsu|rumah\s+sakit|klinik|ipb|universitas|univ|kampus|sekolah|sma|smp|sdn|pesantren"
    r"|kebun\s+raya|taman\s+safari|botani|futsal|lapangan|cluster|residence|perumahan|perum|tol|gunung"
    r"|kab|kota|padjajaran|pajajaran|semplak|dramaga|ciapus|rancamaya|parung|cisarua|puncak|sentul|cibinong|ciomas"
    r"|swimming|pool|bri|bca|bni|mandiri|fore|padjadjaran)\b"
)

# Convenience stores, F&B chains, kiosks, and secondary in-hub amenities that must
# never outrank real stations, malls, landmarks, or campuses in Overture data.
_OVERTURE_MINIMARKET_RE = re.compile(
    r"\b(indomaret|alfamart|alfamidi|lawson|familymart|family\s+mart|circle\s+k|seven\s+eleven|7\s+eleven)\b"
)
_OVERTURE_SUPERMARKET_RE = re.compile(r"\b(superindo|super\s+indo|hypermart|transmart)\b")
_OVERTURE_LOW_PRIO_AMENITY_RE = re.compile(
    r"\b(atm|musala|mushola|musholla|parkir|parking|toilet|wc|restroom|loker|locker|pickup|drop\s*off|dropoff)\b"
)
_OVERTURE_RETAIL_KIOSK_RE = re.compile(
    r"\b("
    r"kfc|mcd|mcdonald|mcdonalds|burger\s+king|pizza\s+hut|hokben|hoka\s+hoka\s+bento"
    r"|subway|starbucks|jco|j\s+co|kopi\s+kenangan|janji\s+jiwa|fore\s+coffee|chatime|mixue"
    r"|bakmi\s+gm|solaria|yoshinoya|marugame|richeese|dunkin|pisang\s+kipas|martabak"
    r"|warmindo|warung|kantin|food\s+court|gerai|kios|kiosk|booth|counter|laundry|reddoorz|oyo"
    r"|jne|jnt|sicepat|anteraja|lion\s+parcel"
    r"|kcp|kcu|bank\s+(?:bri|bca|bni|mandiri|btn|cimb|bukopin|danamon|permata|syariah|dki)"
    r"|rohis|fisioterapi|humas|igd|ugd|icu|poli|poliklinik|apotek|farmasi|radiologi"
    r")\b"
)

# Generic single-word or neighborhood/corridor aliases from places.json that should NOT
# trigger landmark geo-consistency drops on their own.
_GENERIC_ALIAS_SKIP = {
    "gi", "pi", "ta", "cp", "pp", "ps", "tim", "mta", "pim", "mkg", "unj", "uki", "dpr",
    "zoo", "park", "old town", "grand hyatt", "merdeka square", "gambir park",
    "sudirman", "thamrin", "senayan", "kuningan", "fatmawati", "cilandak", "tebet",
    "kemang", "pluit", "menteng", "cikini", "gambir", "palmerah", "grogol", "kalibata",
    "salemba", "juanda", "gajah mada", "casablanca", "mt haryono", "tb simatupang",
    "rasuna said", "satrio", "kebayoran lama", "tanjung duren", "pondok indah",
    "kelapa gading", "pulogadung", "kampung melayu", "pinang ranti", "benhil", "mampang",
    "pancoran", "duren kalibata", "pecenongan", "glodok", "harmoni", "senen", "jatinegara",
    "cawang", "lebak bulus", "rawamangun", "tanah abang", "manggarai", "bundaran hi",
    "kuningan timur", "tebet barat", "matraman east", "scbd edge", "bni city", "setiabudi",
    "gondangdia", "gelora", "karet", "blok a", "blok b", "blok m", "senopati", "ampera",
    "tendean", "kemanggisan", "syahdan", "bina nusantara", "pemuda", "arion", "kompas",
    "penjaringan", "kampung bandan", "muara karang", "katedral", "jakarta kota",
    "kemang selatan", "jl kemang", "taman tebet", "eco park", "gading", "duren",
    "little tokyo", "batik mall", "kereta jarak jauh", "senayan park", "senayan plaza",
    "lrt boulevard", "pantai ancol", "cafe batavia", "pecinan", "petak sembilan",
    "pancoran chinatown", "kebun binatang", "kalibata city", "kuningan mall", "lotte",
    "bellagio", "oakwood", "trans tv", "kapten tendean", "gunawarman", "suryo",
    "atmajaya", "semanggi", "poins", "sctv tower", "podomoro city", "kuningan epicentrum",
    "epicentrum", "rawamangun sport", "salemba hospital", "planetarium", "ashta",
    "sudirman central", "kendal tunnel", "terowongan kendal", "pgmta", "tenabang",
    "bundaran hi mall", "thamrin city", "kemvil", "lippo kemang", "kemang village",
}

_STATION_SUFFIX_RE = re.compile(
    r"\s+(lrt|mrt|grab|indomaret|bca|mastercard|mandiri|astra|bni|bank jakarta)$"
)
_STATION_PREFIX_RE = re.compile(r"^(stasiun|st)\s+")


@dataclass
class CanonicalAnchor:
    label: str
    pattern: re.Pattern[str]
    lat: float
    lng: float
    max_dist_m: float


def _compile_phrase_pattern(phrase: str, negative_lookahead: str = "") -> re.Pattern[str]:
    tokens = [re.escape(t) for t in phrase.split(" ") if t]
    body = r"\s+".join(tokens)
    return re.compile(rf"\b{body}\b{negative_lookahead}")


def build_canonical_anchors(
    curated_places_path: Optional[str],
    transit_network_path: Optional[str],
    default_max_dist_m: float = DEFAULT_CANONICAL_MAX_DIST_M,
) -> List[CanonicalAnchor]:
    """Build geo-consistency anchors from `data/places.json` and rail stops in `data/transit_network.json`."""
    anchors: List[CanonicalAnchor] = []
    seen: Set[Tuple[str, float, float]] = set()

    def add_anchor(label: str, pattern_str: str, lng: float, lat: float, max_dist_m: float = default_max_dist_m, neg_la: str = "") -> None:
        key = (pattern_str, round(lat, 4), round(lng, 4))
        if key in seen:
            return
        seen.add(key)
        anchors.append(
            CanonicalAnchor(
                label=label,
                pattern=re.compile(pattern_str, re.IGNORECASE) if pattern_str.startswith("(?") or "(" in pattern_str or "\\b" in pattern_str else _compile_phrase_pattern(pattern_str, neg_la),
                lat=lat,
                lng=lng,
                max_dist_m=max_dist_m,
            )
        )

    places_by_id: Dict[str, Tuple[float, float]] = {}
    if curated_places_path and os.path.exists(curated_places_path):
        with open(curated_places_path, "r", encoding="utf-8") as fh:
            pdata = json.load(fh)
        for p in pdata.get("places", []):
            pid = p.get("id", "")
            lng, lat = float(p["coord"][0]), float(p["coord"][1])
            places_by_id[pid] = (lng, lat)
            max_d = WIDE_PARK_MAX_DIST_M if pid in {"place-ancol", "place-pik"} else default_max_dist_m
            cat = p.get("category", "")
            raw_name = p.get("name", "")

            # Split `A / B` and extract parenthetical content cleanly.
            variants: Set[str] = set()
            for part in raw_name.split("/"):
                part = part.strip()
                if not part:
                    continue
                m = re.match(r"^(.*?)\s*\(([^)]+)\)\s*$", part)
                if m:
                    base_n = normalize(m.group(1))
                    inner_n = normalize(m.group(2))
                    if base_n:
                        variants.add(base_n)
                    if inner_n and len(inner_n) >= 4:
                        variants.add(inner_n)
                else:
                    vn = normalize(part)
                    if vn:
                        variants.add(vn)

            # Curated multi-word specific aliases (skip generic corridor/district tokens).
            for al in p.get("aliases", []):
                an = normalize(al)
                if not an or an in _GENERIC_ALIAS_SKIP:
                    continue
                if len(an.split(" ")) >= 2 or an in {"monas", "tmii", "rscm", "gbk", "dufan", "ragunan", "ancol", "gancit", "kokas", "sency", "tamcit", "thamcit", "kuncit", "citos", "kalcit"}:
                    variants.add(an)

            for v in sorted(variants):
                if v in _GENERIC_ALIAS_SKIP or len(v) < 4:
                    continue
                # Guard `taman anggrek` against East Jakarta's real `Taman Anggrek Indonesia Permai` (TMII).
                if v == "taman anggrek":
                    add_anchor(pid, r"\b(?:mall\s+)?taman\s+anggrek\b(?!\s+(?:indonesia\s+permai|taip|ragunan|tmii))", lng, lat, max_d)
                elif v == "tanah abang market":
                    add_anchor(pid, "tanah abang market", lng, lat, max_d)
                elif v == "pasar tanah abang":
                    add_anchor(pid, r"\b(?:pasar|ps)\s+tanah\s+abang\b", lng, lat, max_d)
                elif v == "kota tua":
                    add_anchor(pid, "kota tua", lng, lat, max_d)
                elif v == "ancol":
                    add_anchor(pid, r"\bancol\b", lng, lat, WIDE_PARK_MAX_DIST_M)
                elif v == "monas":
                    add_anchor(pid, r"\bmonas\b", lng, lat, max_d)
                elif v == "rumah sakit cipto":
                    add_anchor(pid, r"\b(?:rs|rsup|rsupn|rumah\s+sakit)\b.*\bcipto\b", lng, lat, max_d)
                elif v == "rscm":
                    add_anchor(pid, r"\brscm\b", lng, lat, max_d)
                elif cat in {"mall", "landmark", "station", "campus"} or v in {"pacific place", "kalibata city", "setiabudi one", "kota kasablanka", "m bloc space"}:
                    add_anchor(pid, v, lng, lat, max_d)

        # Explicit high-impact landmark qualifiers that are ambiguous as bare neighborhood names.
        if "place-tanah-abang" in places_by_id:
            lng, lat = places_by_id["place-tanah-abang"]
            add_anchor(
                "tanah-abang-hub",
                r"\b(?:(?:stasiun|st|pasar|ps|(?<!polsek\s)metro)\s+tanah\s+abang|tanah\s+abang\s+(?:train\s+station|station|stasiun|market|pasar|blok\s+[abfg]|pusat\s+grosir|metro))\b",
                lng, lat, default_max_dist_m,
            )
        if "place-blok-m" in places_by_id:
            lng, lat = places_by_id["place-blok-m"]
            add_anchor(
                "blok-m-hub",
                r"\b(?:blok\s*m|m\s*bloc)\b(?!\s*(?:no\b|nomor\b|\d|kav\b|meranti\b))",
                lng, lat, default_max_dist_m,
            )
        if "place-rscm" in places_by_id:
            lng, lat = places_by_id["place-rscm"]
            add_anchor("rscm-cipto", r"\bcipto\s+mangunkusumo\b", lng, lat, default_max_dist_m)
        if "place-gambir" in places_by_id:
            lng, lat = places_by_id["place-gambir"]
            add_anchor("gambir-st", r"\b(?:(?:stasiun|st)\s+gambir|gambir\s+(?:train\s+)?station)\b", lng, lat, default_max_dist_m)
        if "place-manggarai" in places_by_id:
            lng, lat = places_by_id["place-manggarai"]
            add_anchor("manggarai-st", r"\b(?:(?:stasiun|st)\s+manggarai|manggarai\s+(?:train\s+)?station)\b", lng, lat, default_max_dist_m)
        if "place-kelapa-gading" in places_by_id:
            lng, lat = places_by_id["place-kelapa-gading"]
            add_anchor("mkg", r"\b(?:mall|mal)\s+kelapa\s+gading\b", lng, lat, default_max_dist_m)
        if "place-pim" in places_by_id:
            lng, lat = places_by_id["place-pim"]
            add_anchor("pim", r"\bpondok\s+indah\s+mall\b", lng, lat, default_max_dist_m)
        if "place-central-park" in places_by_id:
            lng, lat = places_by_id["place-central-park"]
            add_anchor("central-park", r"\bcentral\s+park\b", lng, lat, default_max_dist_m)
        if "place-dufan" not in places_by_id and "place-ancol" in places_by_id:
            lng, lat = places_by_id["place-ancol"]
            add_anchor("ancol-dufan", r"\b(?:dunia\s+fantasi|dufan)\b", lng, lat, WIDE_PARK_MAX_DIST_M)

    # Canonical RSUP Fatmawati hospital anchor (not in places.json, well-known major hospital).
    add_anchor(
        "rs-fatmawati",
        r"\b(?:rs|rsup|rsud|rsu|rumah\s+sakit)\b.*\bfatmawati\b",
        106.79604, -6.29525, default_max_dist_m,
    )

    # Canonical MRT/LRT/KRL stations from `data/transit_network.json`.
    if transit_network_path and os.path.exists(transit_network_path):
        with open(transit_network_path, "r", encoding="utf-8") as fh:
            tdata = json.load(fh)
        for s in tdata.get("stops", []):
            mode = (s.get("mode") or "").lower()
            if mode not in {"mrt", "lrt", "krl"}:
                continue
            lng, lat = float(s["coord"][0]), float(s["coord"][1])
            raw = normalize(s.get("name") or "")
            core = _STATION_PREFIX_RE.sub("", raw).strip()
            core = _STATION_SUFFIX_RE.sub("", core).strip()
            if len(core) < 4:
                continue
            core_rx = r"\s+".join(re.escape(t) for t in core.split(" "))
            if mode == "krl":
                pat = rf"\b(?:(?:stasiun|st)\s+(?:krl\s+|ka\s+)?{core_rx}|{core_rx}\s+(?:train\s+)?station)\b"
            elif mode == "mrt":
                pat = rf"\b(?:(?:stasiun|st)\s+mrt\s+{core_rx}|mrt\s+(?:station\s+|stasiun\s+)?{core_rx})\b"
            else:
                pat = rf"\b(?:(?:stasiun|st)\s+lrt\s+{core_rx}|lrt\s+(?:station\s+|stasiun\s+)?{core_rx})\b"
            add_anchor(f"stop-{s.get('id', core)}", pat, lng, lat, default_max_dist_m)
            # Bundaran HI is unambiguous even without `mrt` prefix.
            if core == "bundaran hi":
                add_anchor("bundaran-hi", r"\bbundaran\s+hi\b", lng, lat, default_max_dist_m)

    print(f"[Hygiene] Loaded {len(anchors):,} canonical landmark/station geo-consistency anchors", flush=True)
    return anchors


def is_out_of_jakarta_overture(norm_name: str, category: str) -> bool:
    """Return True if an Overture-only non-street/non-alley POI clearly refers to outside Jakarta."""
    if category in {"street", "alley"}:
        return False
    if _OUTSIDE_LANDMARK_PRE_RE.search(norm_name):
        return True
    if _DKI_SAFE_LANDMARK_RE.search(norm_name):
        return False
    if _OUTSIDE_AIRPORT_RE.search(norm_name):
        return True

    # Strip genuine Jakarta arterial road references (e.g. Jl. Raya Bogor, Jl. Raya Bekasi, Ciputat Raya)
    # before testing satellite city tokens, so businesses along Jakarta arterials survive.
    scrubbed = _JKT_SAFE_ARTERIAL_RE.sub(" ", norm_name)
    if _OUTSIDE_CITY_HARD_RE.search(scrubbed):
        return True
    if _BOGOR_TOKEN_RE.search(scrubbed):
        if _BOGOR_NON_FOOD_RE.search(scrubbed) or not _BOGOR_FOOD_RE.search(scrubbed):
            return True
    return False


def is_far_from_canonical(
    norm_name: str,
    lat: float,
    lng: float,
    anchors: List[CanonicalAnchor],
) -> bool:
    """Return True if an Overture POI matches a canonical landmark/station anchor yet sits beyond its radius."""
    for a in anchors:
        if a.pattern.search(norm_name):
            if _dist_m(lat, lng, a.lat, a.lng) > a.max_dist_m:
                return True
    return False


def _classify_overture_retail_override(name_norm: str, conf_bonus: int) -> Optional[Tuple[str, int, str]]:
    """Prevent retail chains, kiosks, ATMs, musalas, etc. from getting mall/landmark/station/campus priority."""
    if _OVERTURE_MINIMARKET_RE.search(name_norm):
        return ("poi", 38 + min(conf_bonus, 2), "minimarket convenience indomaret alfamart lawson toko")
    if _OVERTURE_LOW_PRIO_AMENITY_RE.search(name_norm):
        return ("poi", 36 + min(conf_bonus, 2), "amenity fasilitas")
    if _OVERTURE_RETAIL_KIOSK_RE.search(name_norm):
        return ("poi", 40 + min(conf_bonus, 2), "retail tenant kiosk toko kuliner")
    return None


# ---------------------------------------------------------------------------
# Overture Maps Places
# ---------------------------------------------------------------------------


def fetch_overture_parquet(
    release: str,
    out_parquet: str,
    bbox: Tuple[float, float, float, float],
    duckdb_tmp: str,
) -> None:
    min_lng, min_lat, max_lng, max_lat = bbox
    os.makedirs(os.path.dirname(out_parquet), exist_ok=True)
    con = _new_duckdb(duckdb_tmp)
    try:
        con.execute("LOAD httpfs;")
    except Exception:
        con.execute("INSTALL httpfs; LOAD httpfs;")
    con.execute("SET s3_region = 'us-west-2';")

    s3_path = f"s3://overturemaps-us-west-2/release/{release}/theme=places/type=place/*"
    cols = {
        r[0]
        for r in con.execute(
            f"DESCRIBE SELECT * FROM read_parquet('{s3_path}', filename=false, hive_partitioning=1) LIMIT 0"
        ).fetchall()
    }
    if "taxonomy" in cols:
        cat_sql = "taxonomy.primary AS tax_primary, basic_category"
    else:
        cat_sql = "categories.primary AS tax_primary, NULL AS basic_category"
    op_sql = "AND (operating_status IS NULL OR operating_status = 'open')" if "operating_status" in cols else ""
    brand_sql = "brand.names.primary AS brand_name" if "brand" in cols else "NULL AS brand_name"

    print(f"[Overture] Pulling release/{release} bbox {bbox} via DuckDB S3...", flush=True)
    t0 = time.time()
    out_norm = out_parquet.replace(os.sep, "/")
    con.execute(
        f"""
        COPY (
          SELECT
            id,
            names.primary AS primary_name,
            list_extract(map_values(names.common), 1) AS common_name,
            {cat_sql},
            confidence,
            (bbox.xmin + bbox.xmax) * 0.5 AS lng,
            (bbox.ymin + bbox.ymax) * 0.5 AS lat,
            {brand_sql}
          FROM read_parquet('{s3_path}', filename=false, hive_partitioning=1)
          WHERE bbox.xmin >= {min_lng} AND bbox.xmax <= {max_lng}
            AND bbox.ymin >= {min_lat} AND bbox.ymax <= {max_lat}
            {op_sql}
        ) TO '{out_norm}' (FORMAT PARQUET, COMPRESSION ZSTD);
        """
    )
    cnt = con.execute(f"SELECT count(*) FROM read_parquet('{out_norm}')").fetchone()[0]
    print(f"  Saved {cnt:,} Overture rows in {time.time() - t0:.1f}s", flush=True)
    con.close()


def _classify_overture(
    tax_primary: str,
    basic_cat: str,
    confidence: float,
    min_conf: float,
    name_norm: str = "",
) -> Optional[Tuple[str, int, str]]:
    tp = (tax_primary or "").lower()
    bc = (basic_cat or "").lower()
    combined = f"{tp} {bc}"

    if tp in OVERTURE_NOISY_CATEGORIES or bc in OVERTURE_NOISY_CATEGORIES:
        if confidence < 0.85:
            return None

    is_high_value = any(k in combined for k in OVERTURE_HIGH_VALUE_KEYWORDS)
    required_conf = min(0.48, min_conf) if is_high_value else min_conf
    if confidence < required_conf:
        return None

    # Use primary taxonomy first so mall tenants / hospital departments don't inherit mall/hospital!
    primary = tp if tp else bc
    conf_bonus = 4 if confidence >= 0.90 else (2 if confidence >= 0.75 else 0)

    # De-prioritize retail chains, kiosks, ATMs, musalas, and in-hub tenants before assigning
    # high-value categories (Overture frequently tags Indomaret/Alfamart/ATM as mall/landmark!).
    retail_override = _classify_overture_retail_override(name_norm, conf_bonus)
    if retail_override is not None:
        # Preserve genuine MRT/LRT/KRL station names even if sponsored (e.g. `Stasiun MRT Fatmawati Indomaret`).
        is_official_rail = bool(re.search(r"\b(mrt|lrt|krl|commuter)\b", name_norm)) and primary in {
            "train_station", "subway_station", "transit_station"
        }
        if not is_official_rail:
            return retail_override
    if _OVERTURE_SUPERMARKET_RE.search(name_norm):
        return ("poi", 46 + min(conf_bonus, 2), "supermarket pasar swalayan belanja")

    if primary in {"shopping_mall", "shopping_center", "department_store"}:
        return ("mall", 70, "mall mal plaza shopping pusat perbelanjaan")
    if primary in {"college_university", "university", "college"} or (
        "university" in primary and not any(x in name_norm for x in ("hospital", "rs ", "rumah sakit", "kantin", "cafe"))
    ):
        return ("campus", 70, "campus kampus university universitas")
    if primary == "hospital" and not any(x in name_norm for x in ("parkir", "kantin", "atm ", "bri ", "bca ", "mandiri ", "bni ", "apotek ", "reddoorz", "hotel ")):
        return ("landmark", 70, "hospital rumah sakit rs")
    if primary in {"train_station", "subway_station", "bus_station", "transit_station", "airport", "ferry_terminal"}:
        if any(x in name_norm for x in ("rs ", "rsia ", "rumah sakit", "klinik", "gg ", "gang ")):
            return ("poi", 50 + conf_bonus, "clinic klinik" if "rs" in name_norm else "gang gg alley")
        return ("station", 66, "station stasiun terminal")
    if primary in {"museum", "landmark", "monument", "zoo", "theme_park", "amusement_park", "stadium"}:
        return ("landmark", 68, "landmark wisata monument monumen")
    if primary == "historic_site":
        return ("landmark", 54, "landmark wisata historic sejarah")
    if primary in {"government_office", "courthouse", "embassy", "police", "police_station", "fire_station", "post_office"}:
        return ("office", 58, "government pemerintah kantor office")
    if primary in {"corporate_or_business_office", "office", "coworking_space"} or bc == "corporate_or_business_office":
        return ("office", 50 + conf_bonus, "office kantor coworking")
    if primary in {"school", "elementary_school", "middle_school", "high_school", "religious_school", "place_of_learning", "education", "library"}:
        return ("poi", 56 + conf_bonus, "school sekolah pendidikan kampus")
    if primary in {"apartment", "apartment_or_condo", "condominium", "residential_building", "housing_development"}:
        return ("poi", 56 + conf_bonus, "apartment apartemen residen hunian")
    if primary in {"park", "botanical_garden", "beach", "national_park", "city_park"}:
        return ("poi", 56 + conf_bonus, "park taman wisata")
    if primary in {"hotel", "lodging", "resort", "hostel", "motel", "guest_house"} or bc == "lodging":
        return ("poi", 52 + conf_bonus, "hotel penginapan lodging")
    if primary in {"muslim_place_of_worship", "mosque"} or bc == "muslim_place_of_worship":
        return ("poi", 52 + conf_bonus, "mosque masjid mushola islam")
    if primary in {"christian_place_of_worship", "church", "catholic_church"} or bc == "christian_place_of_worship":
        return ("poi", 52 + conf_bonus, "church gereja christian catholic")
    if any(k in combined for k in ("buddhist", "hindu", "temple", "worship")):
        return ("poi", 50 + conf_bonus, "temple vihara pura worship")
    if any(k in primary for k in ("market", "farmers_market")):
        return ("poi", 56 + conf_bonus, "market pasar")
    if primary in {"coffee_shop", "cafe"} or bc in {"coffee_shop", "cafe"}:
        return ("poi", 48 + conf_bonus, "cafe kafe kopi coffee nongkrong")
    if any(k in combined for k in ("restaurant", "casual_eatery", "diner", "fast_food", "bakery", "bar", "pub", "food")):
        return ("poi", 46 + conf_bonus, "restaurant restoran rumah makan warung kuliner")
    if any(k in primary for k in ("pharmacy", "drugstore")):
        return ("poi", 52 + conf_bonus, "pharmacy apotek apotik obat")
    if any(k in primary for k in ("clinic", "outpatient", "dentist", "health_care", "doctor", "medical")):
        return ("poi", 52 + conf_bonus, "clinic klinik puskesmas dokter kesehatan")
    if any(k in combined for k in ("convenience_store", "grocery_store", "supermarket")):
        kw = "supermarket pasar swalayan belanja" if "supermarket" in combined else "minimarket convenience indomaret alfamart toko"
        return ("poi", 48 + conf_bonus, kw)
    if any(k in combined for k in ("bank", "atm", "financial")):
        return ("poi", 48 + conf_bonus, "bank atm keuangan")
    if any(k in combined for k in ("gym", "fitness", "sport")):
        return ("poi", 48 + conf_bonus, "gym fitness olahraga sport")
    if any(k in combined for k in ("gas_station", "fuel")):
        return ("poi", 50 + conf_bonus, "spbu pom bensin gas station")
    if any(k in combined for k in ("cinema", "movie_theater", "theater")):
        return ("poi", 52 + conf_bonus, "cinema bioskop teater")
    if any(k in combined for k in ("laundry", "dry_clean")):
        return ("poi", 44 + conf_bonus, "laundry cuci")
    if any(k in combined for k in ("fashion", "clothing", "shoe", "electronics", "bookstore", "hardware", "furniture", "pet_store", "shopping", "store", "shop")):
        return ("poi", 45 + conf_bonus, "shop toko belanja store")
    if any(k in combined for k in ("beauty_salon", "hair_salon", "spa", "barber")):
        return ("poi", 45 + conf_bonus, "salon barbershop spa kecantikan")
    return ("poi", 44 + conf_bonus, primary.replace("_", " "))


def load_overture_records(
    parquet_path: str,
    spatial: JakartaSpatialIndex,
    min_conf: float,
    canonical_anchors: Optional[List[CanonicalAnchor]] = None,
) -> Tuple[List[PlaceRecord], Dict[str, int]]:
    t0 = time.time()
    print(f"[Overture] Filtering & clipping {parquet_path} to mainland DKI Jakarta...", flush=True)
    con = duckdb.connect()
    p_norm = parquet_path.replace(os.sep, "/")
    cols = {r[0] for r in con.execute(f"DESCRIBE SELECT * FROM read_parquet('{p_norm}') LIMIT 0").fetchall()}
    tax_col = "tax_primary" if "tax_primary" in cols else ("cat_primary" if "cat_primary" in cols else "NULL")
    basic_col = "basic_category" if "basic_category" in cols else "NULL"
    rows = con.execute(
        f"""
        SELECT id, primary_name, common_name, {tax_col}, {basic_col}, confidence, lng, lat, brand_name
        FROM read_parquet('{p_norm}')
        WHERE primary_name IS NOT NULL AND confidence IS NOT NULL AND lng IS NOT NULL AND lat IS NOT NULL
        """
    ).fetchall()
    con.close()

    out: List[PlaceRecord] = []
    skipped_outside = 0
    skipped_junk = 0
    skipped_cat_conf = 0
    skipped_out_of_jkt_city = 0
    skipped_far_canonical = 0
    anchors = canonical_anchors or []
    for oid, pname, cname, tp, bc, conf, lng, lat, bname in rows:
        name = clean_display_name(pname)
        nn = normalize(name)
        if is_junk_name(name, nn) or _OVERTURE_ADDR_SPAM_RE.search(name):
            skipped_junk += 1
            continue
        cls = _classify_overture(tp or "", bc or "", float(conf), min_conf, nn)
        if cls is None:
            skipped_cat_conf += 1
            continue
        cat, prio, kw = cls
        lat_f = float(lat)
        lng_f = float(lng)
        loc = spatial.lookup(lng_f, lat_f)
        if loc is None:
            skipped_outside += 1
            continue
        if is_out_of_jakarta_overture(nn, cat):
            skipped_out_of_jkt_city += 1
            continue
        if anchors and is_far_from_canonical(nn, lat_f, lng_f, anchors):
            skipped_far_canonical += 1
            continue
        district, sub_area = loc
        extras: List[str] = []
        if cname and clean_display_name(cname) != name:
            extras.append(clean_display_name(cname))
        if bname and clean_display_name(bname) != name:
            extras.append(clean_display_name(bname))
        out.append(
            PlaceRecord(
                id=f"ov-{str(oid)[:24]}",
                name=name,
                norm_name=nn,
                category=cat,
                district=district,
                sub_area=sub_area,
                lat=round(lat_f, 6),
                lng=round(lng_f, 6),
                priority=prio,
                source="overture",
                extra_names=extras,
                category_keywords=kw,
                confidence=float(conf),
            )
        )
    dropped = {
        "outside_poly": skipped_outside,
        "junk": skipped_junk,
        "cat_conf": skipped_cat_conf,
        "out_of_jkt_city": skipped_out_of_jkt_city,
        "far_canonical": skipped_far_canonical,
    }
    print(
        f"  Kept {len(out):,} Overture records in {time.time() - t0:.1f}s "
        f"(dropped: outside_poly={skipped_outside:,}, out_of_jkt_city={skipped_out_of_jkt_city:,}, "
        f"far_canonical={skipped_far_canonical:,}, junk={skipped_junk:,}, cat/conf={skipped_cat_conf:,})",
        flush=True,
    )
    return out, dropped


# ---------------------------------------------------------------------------
# Deduplication & merge (OSM + Overture within ~80m)
# ---------------------------------------------------------------------------


def _cell(lat: float, lng: float) -> Tuple[int, int]:
    return (int(math.floor(lat / DEDUPE_CELL_DEG)), int(math.floor(lng / DEDUPE_CELL_DEG)))


def _dist_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    cos_lat = math.cos(math.radians(-6.2))
    return math.hypot((lng1 - lng2) * 111320.0 * cos_lat, (lat1 - lat2) * 110540.0)


def merge_and_deduplicate(
    admin_records: List[PlaceRecord],
    street_records: List[PlaceRecord],
    osm_pois: List[PlaceRecord],
    overture_pois: List[PlaceRecord],
) -> List[PlaceRecord]:
    t0 = time.time()
    print("[Merge] Deduplicating OSM + Overture within ~80m cells...", flush=True)

    final_records: List[PlaceRecord] = []
    grid: Dict[Tuple[str, int, int], List[int]] = collections.defaultdict(list)
    seen_ids: Set[str] = set()

    def unique_id(rid: str) -> str:
        if rid not in seen_ids:
            seen_ids.add(rid)
            return rid
        i = 2
        while f"{rid}-{i}" in seen_ids:
            i += 1
        out_id = f"{rid}-{i}"
        seen_ids.add(out_id)
        return out_id

    def add_or_merge(rec: PlaceRecord, merge_source_on_hit: bool) -> None:
        cx, cy = _cell(rec.lat, rec.lng)
        best_idx: Optional[int] = None
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                bucket = grid.get((rec.norm_name, cx + dx, cy + dy))
                if not bucket:
                    continue
                for idx in bucket:
                    prev = final_records[idx]
                    if (prev.category in {"street", "alley"}) != (rec.category in {"street", "alley"}):
                        continue
                    if _dist_m(prev.lat, prev.lng, rec.lat, rec.lng) <= 100.0:
                        best_idx = idx
                        break
                if best_idx is not None:
                    break
            if best_idx is not None:
                break

        if best_idx is None:
            rec.id = unique_id(rec.id)
            idx = len(final_records)
            final_records.append(rec)
            grid[(rec.norm_name, cx, cy)].append(idx)
            return

        existing = final_records[best_idx]
        if existing.category in {"kecamatan", "kelurahan"}:
            if rec.extra_names:
                existing.extra_names.extend(rec.extra_names)
            return

        if merge_source_on_hit and existing.source == "osm" and rec.source == "overture":
            existing.source = "osm+overture"
            existing.priority = min(76, max(existing.priority, rec.priority) + 4)
        elif rec.priority > existing.priority:
            existing.priority = rec.priority
            if existing.source == "overture" and rec.source == "overture":
                existing.lat = rec.lat
                existing.lng = rec.lng
        if not existing.sub_area and rec.sub_area:
            existing.sub_area = rec.sub_area
        if rec.extra_names:
            existing.extra_names.extend(rec.extra_names)
        if rec.category_keywords and rec.category_keywords not in existing.category_keywords:
            existing.category_keywords = f"{existing.category_keywords} {rec.category_keywords}".strip()

    for r in admin_records:
        r.id = unique_id(r.id)
        idx = len(final_records)
        final_records.append(r)
        cx, cy = _cell(r.lat, r.lng)
        grid[(r.norm_name, cx, cy)].append(idx)

    for r in sorted(osm_pois, key=lambda x: (-x.priority, -x.confidence, x.id)):
        add_or_merge(r, merge_source_on_hit=False)

    for r in sorted(overture_pois, key=lambda x: (-x.confidence, -x.priority, x.id)):
        add_or_merge(r, merge_source_on_hit=True)

    for r in sorted(street_records, key=lambda x: (-x.priority, x.name, x.district)):
        r.id = unique_id(r.id)
        final_records.append(r)

    print(f"  Final merged count: {len(final_records):,} rows in {time.time() - t0:.1f}s", flush=True)
    return final_records


# ---------------------------------------------------------------------------
# SQLite FTS5 writer + gzip + SHA-256 + benchmark
# ---------------------------------------------------------------------------


def write_sqlite_db(
    records: List[PlaceRecord],
    output_db: str,
    bbox: Tuple[float, float, float, float],
    overture_release: str,
) -> Dict[str, object]:
    os.makedirs(os.path.dirname(output_db), exist_ok=True)
    if os.path.exists(output_db):
        os.remove(output_db)

    t0 = time.time()
    print(f"[SQLite] Building FTS5 database at {output_db}...", flush=True)
    con = sqlite3.connect(output_db)
    con.execute("PRAGMA page_size = 4096;")
    con.execute("PRAGMA journal_mode = OFF;")
    con.execute("PRAGMA synchronous = OFF;")
    con.execute("PRAGMA temp_store = MEMORY;")

    con.execute("CREATE TABLE places_meta (key TEXT PRIMARY KEY, value TEXT);")
    con.execute(
        """
        CREATE TABLE places (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            norm_name TEXT NOT NULL,
            category TEXT NOT NULL,
            district TEXT NOT NULL,
            sub_area TEXT NOT NULL DEFAULT '',
            lat REAL NOT NULL,
            lng REAL NOT NULL,
            priority INTEGER NOT NULL,
            source TEXT NOT NULL,
            aliases TEXT NOT NULL DEFAULT ''
        );
        """
    )
    con.execute(
        """
        CREATE VIRTUAL TABLE places_fts USING fts5(
            norm_name,
            aliases,
            sub_area,
            district_search,
            content='',
            tokenize='unicode61 remove_diacritics 2'
        );
        """
    )

    counts_by_cat: Dict[str, int] = collections.Counter()
    counts_by_src: Dict[str, int] = collections.Counter()
    counts_by_dist: Dict[str, int] = collections.Counter()

    batch_places = []
    batch_fts = []
    for rowid, rec in enumerate(records, start=1):
        aliases = expand_aliases(rec.norm_name, rec.extra_names, rec.category_keywords)
        dist_search = DISTRICT_SEARCH_MAP.get(rec.district, normalize(rec.district))
        batch_places.append(
            (
                rowid,
                rec.id,
                rec.name,
                rec.norm_name,
                rec.category,
                rec.district,
                rec.sub_area,
                rec.lat,
                rec.lng,
                rec.priority,
                rec.source,
                aliases,
            )
        )
        batch_fts.append((rowid, rec.norm_name, aliases, normalize(rec.sub_area), dist_search))
        counts_by_cat[rec.category] += 1
        counts_by_src[rec.source] += 1
        counts_by_dist[rec.district] += 1

    with con:
        con.executemany(
            """
            INSERT INTO places (rowid, id, name, norm_name, category, district, sub_area, lat, lng, priority, source, aliases)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """,
            batch_places,
        )
        con.executemany(
            """
            INSERT INTO places_fts (rowid, norm_name, aliases, sub_area, district_search)
            VALUES (?, ?, ?, ?, ?);
            """,
            batch_fts,
        )
        meta = {
            "version": SCHEMA_VERSION,
            "built_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sources": (
                f"OpenStreetMap (Geofabrik java-latest, ODbL 1.0) + "
                f"Overture Maps Places ({overture_release}, CC0/CDLA-Permissive-2.0) + "
                f"DipJKT jakarta_kecamatan.json"
            ),
            "total_count": str(len(records)),
            "osm_count": str(counts_by_src.get("osm", 0)),
            "overture_count": str(counts_by_src.get("overture", 0)),
            "osm_overture_count": str(counts_by_src.get("osm+overture", 0)),
            "bbox": f"{bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]}",
            "counts_by_category": json.dumps(dict(sorted(counts_by_cat.items()))),
            "counts_by_district": json.dumps(dict(sorted(counts_by_dist.items()))),
        }
        con.executemany("INSERT INTO places_meta (key, value) VALUES (?, ?);", list(meta.items()))

    con.execute("CREATE INDEX idx_places_norm_name ON places(norm_name);")
    print("  Optimizing FTS5 index & VACUUM...", flush=True)
    con.execute("INSERT INTO places_fts(places_fts) VALUES('optimize');")
    con.commit()
    con.execute("VACUUM;")
    con.execute("ANALYZE;")
    con.commit()
    con.execute("PRAGMA journal_mode = DELETE;")
    con.close()
    print(f"  Built SQLite FTS5 DB in {time.time() - t0:.1f}s", flush=True)

    return {
        "total": len(records),
        "by_category": dict(sorted(counts_by_cat.items())),
        "by_source": dict(sorted(counts_by_src.items())),
        "by_district": dict(sorted(counts_by_dist.items())),
    }


def gzip_and_hash(output_db: str, output_gz: str) -> Tuple[int, int, str]:
    print(f"[Gzip] Compressing {output_db} -> {output_gz} (level 9)...", flush=True)
    t0 = time.time()
    sha = hashlib.sha256()
    with open(output_db, "rb") as src, gzip.open(output_gz, "wb", compresslevel=9) as dst:
        while True:
            chunk = src.read(1024 * 1024)
            if not chunk:
                break
            dst.write(chunk)
    with open(output_gz, "rb") as gz:
        while True:
            chunk = gz.read(1024 * 1024)
            if not chunk:
                break
            sha.update(chunk)
    digest = sha.hexdigest()
    sha_path = f"{output_gz}.sha256"
    with open(sha_path, "w", encoding="utf-8") as sf:
        sf.write(f"{digest}  {os.path.basename(output_gz)}\n")
    db_bytes = os.path.getsize(output_db)
    gz_bytes = os.path.getsize(output_gz)
    print(
        f"  DB={db_bytes / (1024*1024):.2f} MB, GZ={gz_bytes / (1024*1024):.2f} MB, "
        f"SHA256={digest} ({time.time() - t0:.1f}s)",
        flush=True,
    )
    return db_bytes, gz_bytes, digest


BENCHMARK_QUERIES = [
    "sman 49",
    "seberang sman 49",
    "across sman 49",
    "jalan sudirman",
    "jln sudirman",
    "gang",
    "gg mawar",
    "kemang",
    "pondok indah",
    "kopi",
    "rs fatmawati",
    "rumah sakit fatmawati",
    "grand indonesia",
    "kelurahan jagakarsa",
    "jaksel",
    "jakpus",
    "apotek menteng",
    "masjid istiqlal",
    "universitas indonesia",
    "kalibata city",
    "pasar minggu",
    "stasiun tebet",
    "indomaret kemang",
    "kopi kenangan jaksel",
    "taman suropati",
]


def run_benchmark(output_db: str) -> None:
    print("\n[Benchmark] Read-only FTS5 query latency (25 queries):", flush=True)
    uri = f"file:{output_db.replace(os.sep, '/')}?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    sql = """
        SELECT p.name, p.category, p.district, p.sub_area, p.source, p.priority,
               bm25(places_fts, 10.0, 5.0, 3.0, 2.0) AS rank
        FROM places_fts
        JOIN places p ON p.rowid = places_fts.rowid
        WHERE places_fts MATCH ?
        ORDER BY rank ASC, p.priority DESC
        LIMIT 5
    """

    def to_fts_query(q: str) -> str:
        toks = [t for t in normalize(q).split(" ") if t]
        return " AND ".join(f'"{t}"*' for t in toks)

    latencies_ms: List[float] = []
    for q in BENCHMARK_QUERIES:
        fq = to_fts_query(q)
        if not fq:
            continue
        t0 = time.perf_counter()
        rows = con.execute(sql, (fq,)).fetchall()
        dt_ms = (time.perf_counter() - t0) * 1000.0
        latencies_ms.append(dt_ms)
        top = "; ".join(f"{r[0]} [{r[1]}|{r[2]}|{r[3]}|{r[4]}]" for r in rows[:3])
        print(f"  {q:<22} {dt_ms:6.2f} ms  ({len(rows)} hits) -> {top}", flush=True)

    lat_sorted = sorted(latencies_ms)
    print(
        f"  Cold/First-pass P50={lat_sorted[len(lat_sorted)//2]:.2f} ms  "
        f"P95={lat_sorted[int(math.ceil(0.95*len(lat_sorted)))-1]:.2f} ms  "
        f"Max={max(lat_sorted):.2f} ms",
        flush=True,
    )

    warm_ms: List[float] = []
    for _ in range(3):
        for q in BENCHMARK_QUERIES:
            fq = to_fts_query(q)
            t0 = time.perf_counter()
            con.execute(sql, (fq,)).fetchall()
            warm_ms.append((time.perf_counter() - t0) * 1000.0)
    ws = sorted(warm_ms)
    print(
        f"  Warm P50={ws[len(ws)//2]:.2f} ms  "
        f"P95={ws[int(math.ceil(0.95*len(ws)))-1]:.2f} ms  "
        f"Max={max(ws):.2f} ms",
        flush=True,
    )
    con.close()


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def parse_bbox(s: str) -> Tuple[float, float, float, float]:
    parts = [float(x.strip()) for x in s.split(",")]
    if len(parts) != 4:
        raise ValueError("bbox must be min_lng,min_lat,max_lng,max_lat")
    return (parts[0], parts[1], parts[2], parts[3])


def main() -> int:
    parser = argparse.ArgumentParser(description="Build DipJKT jakarta_places.db (SQLite FTS5)")
    parser.add_argument(
        "--osm-pbf",
        default=os.path.join(DEFAULT_SCRATCH_DIR, "downloads", "java-latest.osm.pbf"),
        help="Path to Geofabrik java-latest.osm.pbf.",
    )
    parser.add_argument(
        "--work-dir",
        default=os.path.join(DEFAULT_SCRATCH_DIR, "tmp"),
        help="Intermediate Parquet directory.",
    )
    parser.add_argument(
        "--reuse-osm-extract",
        action="store_true",
        help="Reuse existing jkt_{nodes,rels,ways}.parquet in --work-dir.",
    )
    parser.add_argument(
        "--overture-parquet",
        default=os.path.join(DEFAULT_SCRATCH_DIR, "downloads", "overture_jakarta_v2.parquet"),
        help="Path to local bbox-filtered Overture Places Parquet.",
    )
    parser.add_argument(
        "--fetch-overture",
        action="store_true",
        help="Download bbox-filtered Overture Places Parquet via DuckDB S3.",
    )
    parser.add_argument(
        "--overture-release",
        default=DEFAULT_OVERTURE_RELEASE,
        help=f"Overture Maps release tag (default: {DEFAULT_OVERTURE_RELEASE}).",
    )
    parser.add_argument(
        "--kecamatan-json",
        default=DEFAULT_KECAMATAN_JSON,
        help="Canonical data/jakarta_kecamatan.json path.",
    )
    parser.add_argument(
        "--curated-places-json",
        default=DEFAULT_CURATED_PLACES_JSON,
        help="Canonical data/places.json path for geo-consistency filtering.",
    )
    parser.add_argument(
        "--transit-network-json",
        default=DEFAULT_TRANSIT_NETWORK_JSON,
        help="Canonical data/transit_network.json path for major rail station geo-consistency filtering.",
    )
    parser.add_argument(
        "--canonical-max-dist-m",
        type=float,
        default=DEFAULT_CANONICAL_MAX_DIST_M,
        help=f"Max allowed distance (meters) for Overture POIs matching a canonical landmark/station (default: {DEFAULT_CANONICAL_MAX_DIST_M}).",
    )
    parser.add_argument(
        "--output-db",
        default=os.path.join(DEFAULT_SCRATCH_DIR, "jakarta_places.db"),
        help="Output SQLite FTS5 DB path.",
    )
    parser.add_argument(
        "--output-gz",
        default=None,
        help="Output gzip path (default: <output-db>.gz).",
    )
    parser.add_argument(
        "--duckdb-tmp",
        default=os.path.join(DEFAULT_SCRATCH_DIR, "duckdb-tmp"),
        help="DuckDB temp/extension directory (keep on D:).",
    )
    parser.add_argument(
        "--bbox",
        default="106.68,-6.37,106.98,-6.09",
        help="min_lng,min_lat,max_lng,max_lat",
    )
    parser.add_argument(
        "--min-overture-conf",
        type=float,
        default=0.55,
        help="Minimum Overture confidence for general consumer POIs (default: 0.55).",
    )
    parser.add_argument("--skip-bench", action="store_true")
    args = parser.parse_args()

    bbox = parse_bbox(args.bbox)
    output_gz = args.output_gz or f"{args.output_db}.gz"
    os.makedirs(args.work_dir, exist_ok=True)
    os.makedirs(args.duckdb_tmp, exist_ok=True)

    t_start = time.time()

    if args.fetch_overture or not os.path.exists(args.overture_parquet):
        fetch_overture_parquet(args.overture_release, args.overture_parquet, bbox, args.duckdb_tmp)

    parquets = {
        "nodes": os.path.join(args.work_dir, "jkt_nodes.parquet").replace(os.sep, "/"),
        "rels": os.path.join(args.work_dir, "jkt_rels.parquet").replace(os.sep, "/"),
        "ways": os.path.join(args.work_dir, "jkt_ways.parquet").replace(os.sep, "/"),
    }
    if not args.reuse_osm_extract or not all(os.path.exists(p) for p in parquets.values()):
        if not os.path.exists(args.osm_pbf):
            print(f"ERROR: OSM PBF not found at {args.osm_pbf}", file=sys.stderr)
            return 2
        parquets = extract_osm_parquets(args.osm_pbf, args.work_dir, bbox, args.duckdb_tmp)

    spatial, admin_records, street_records, osm_pois = load_osm_records(
        parquets, args.kecamatan_json, bbox, args.duckdb_tmp
    )
    canonical_anchors = build_canonical_anchors(
        args.curated_places_json, args.transit_network_json, args.canonical_max_dist_m
    )
    overture_pois, ov_dropped = load_overture_records(
        args.overture_parquet, spatial, args.min_overture_conf, canonical_anchors
    )
    merged = merge_and_deduplicate(admin_records, street_records, osm_pois, overture_pois)
    stats = write_sqlite_db(merged, args.output_db, bbox, args.overture_release)
    db_bytes, gz_bytes, sha256 = gzip_and_hash(args.output_db, output_gz)

    print("\n=== BUILD SUMMARY ===")
    print(f"Total rows: {stats['total']:,}")
    print(f"By source:   {stats['by_source']}")
    print(f"By district: {stats['by_district']}")
    print(f"By category: {stats['by_category']}")
    print(f"Overture dropped: {ov_dropped}")
    print(f"DB size: {db_bytes / (1024*1024):.2f} MB  |  GZ size: {gz_bytes / (1024*1024):.2f} MB")
    print(f"SHA-256: {sha256}")
    print(f"Elapsed: {time.time() - t_start:.1f}s")

    if not args.skip_bench:
        run_benchmark(args.output_db)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
