use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OpenFlags};

use crate::data::{KecamatanData, PlacesData, TransitNetwork};
use crate::geo::haversine_meters;
use crate::models::{Place, PlaceCategory, Stop, TransitMode};

const STOP_DEDUPE_CELL_DEG: f64 = 0.0015; // ~167m cell at Jakarta latitude (-6.2)
const MERGE_DEDUPE_CELL_DEG: f64 = 0.0009; // ~100m cell at Jakarta latitude (-6.2)
const STATION_NEAR_DEDUPE_METERS: f64 = 200.0;
const FTS_CANDIDATE_LIMIT: usize = 120;
const MAX_FTS_QUERY_TOKENS: usize = 8;
const MAX_SEARCH_QUERY_CHARS: usize = 128;
const MAX_LAYER1_QUERY_TOKENS: usize = 12;

pub const LAYER1_SOURCE_ID: &str = "curated-layer1-v2";
pub const LAYER2_SOURCE_ID: &str = "jakarta-fts5-v1";
const CURATED_PRIORITY: u32 = 100;
const KECAMATAN_PRIORITY: u32 = 82;
const DIST1_AUTHORITY_BOOST: u32 = 6;
const KIOSK_POI_PENALTY: u32 = 25;

/// Station qualifier tokens used to detect near-duplicate station/halte variants.
const STATION_INDICATOR_TOKENS: &[&str] = &["stasiun", "st", "halte", "transjakarta", "ka"];

/// Tokens stripped when building a canonical core station key for ~200m deduplication.
const STATION_STRIP_TOKENS: &[&str] = &[
    "stasiun",
    "st",
    "ka",
    "halte",
    "transjakarta",
    "plaza",
    "jakarta",
];

/// Retail/kiosk/facility POI keywords de-ranked on non-kiosk queries so real stations win.
const KIOSK_POI_TOKENS: &[&str] = &[
    "lawson",
    "indomaret",
    "alfamart",
    "alfamidi",
    "familymart",
    "kfc",
    "mcd",
    "mcdonalds",
    "burger",
    "starbucks",
    "subway",
    "hokben",
    "solaria",
    "mixue",
    "chatime",
    "atm",
    "musala",
    "mushola",
    "musholla",
    "mushalla",
    "toilet",
    "wc",
    "warung",
    "kios",
    "kiosk",
    "konter",
    "minimarket",
    "apotek",
    "laundry",
    "parkir",
    "parking",
    "loket",
];

/// Multi-word and shorthand phrase replacements (checked longest-first on token boundaries).
/// District aliases are included here so `canon_q` and `canon_district` normalize identically.
const PHRASE_CANON_RULES: &[(&[&str], &str)] = &[
    (&["rumah", "sakit", "umum", "daerah"], "rumah sakit"),
    (&["rumah", "sakit", "umum", "pusat"], "rumah sakit"),
    (&["rumah", "sakit", "umum"], "rumah sakit"),
    (&["rumah", "sakit"], "rumah sakit"),
    (&["rsup"], "rumah sakit"),
    (&["rsud"], "rumah sakit"),
    (&["rsu"], "rumah sakit"),
    (&["rs"], "rumah sakit"),
    (&["sma", "negeri"], "sma negeri"),
    (&["sman"], "sma negeri"),
    (&["smp", "negeri"], "smp negeri"),
    (&["smpn"], "smp negeri"),
    (&["smk", "negeri"], "smk negeri"),
    (&["smkn"], "smk negeri"),
    (&["sd", "negeri"], "sd negeri"),
    (&["sdn"], "sd negeri"),
    (&["jakarta", "selatan"], "south jakarta"),
    (&["south", "jakarta"], "south jakarta"),
    (&["jaksel"], "south jakarta"),
    (&["jakarta", "pusat"], "central jakarta"),
    (&["central", "jakarta"], "central jakarta"),
    (&["jakpus"], "central jakarta"),
    (&["jakarta", "barat"], "west jakarta"),
    (&["west", "jakarta"], "west jakarta"),
    (&["jakbar"], "west jakarta"),
    (&["jakarta", "timur"], "east jakarta"),
    (&["east", "jakarta"], "east jakarta"),
    (&["jaktim"], "east jakarta"),
    (&["jakarta", "utara"], "north jakarta"),
    (&["north", "jakarta"], "north jakarta"),
    (&["jakut"], "north jakarta"),
];

/// Single-token bidirectional synonym groups (name tokens & query expansion).
/// `tj <-> tanjung` is kept separate so transit mode aliases (`TJ`, `TJ 1`) are never rewritten.
const SINGLE_SYNONYM_GROUPS: &[(&[&str], &str)] = &[
    (&["sbr", "seberang", "across"], "seberang"),
    (&["jln", "jl", "jalan"], "jalan"),
    (&["gg", "gang"], "gang"),
    (&["ps", "pasar"], "pasar"),
    (&["st", "stasiun"], "stasiun"),
    (&["term", "terminal"], "terminal"),
    (&["perum", "perumahan"], "perumahan"),
    (&["kb", "kebon"], "kebon"),
    (&["kp", "kampung"], "kampung"),
];

const TJ_SYNONYM_GROUP: &[&str] = &["tj", "tanjung"];

const DISTRICT_GROUPS: &[&[&str]] = &[
    &["south jakarta", "jakarta selatan", "jaksel"],
    &["central jakarta", "jakarta pusat", "jakpus"],
    &["west jakarta", "jakarta barat", "jakbar"],
    &["east jakarta", "jakarta timur", "jaktim"],
    &["north jakarta", "jakarta utara", "jakut"],
];

/// Pluggable geocoding interface so Layer 1 offline search and Layer 2 SQLite FTS5
/// Jakarta-wide search share identical HTTP handlers.
pub trait PlaceGeocoder: Send + Sync {
    fn source_id(&self) -> &'static str;
    fn is_unsolved_starter(&self) -> bool;
    fn places_count(&self) -> Option<u64> {
        None
    }
    fn search(&self, query: &str, limit: usize) -> Vec<Place>;
}

#[derive(Debug, Clone)]
struct SearchEntry {
    place: Place,
    is_curated: bool,
    from_layer1: bool,
    priority: u32,
    lower_name: String,
    norm_name: String,
    canon_name: String,
    norm_district: String,
    canon_district: String,
    norm_sub_area: String,
    canon_sub_area: String,
    norm_aliases: Vec<String>,
    canon_aliases: Vec<String>,
    has_canon_diff: bool,
    station_core: Option<String>,
    has_kiosk_token: bool,
    name_tokens: Vec<String>,
    haystack_tokens: Vec<String>,
    cell_100m: (i32, i32),
}

/// Curated offline/starter Jakarta landmark + 42 mainland *kecamatan* + deduplicated
/// transit stop/halte geocoder with strict Rust↔TS parity (`src/data/places.ts`).
#[derive(Debug, Clone)]
pub struct CuratedPlaceGeocoder {
    entries: Vec<SearchEntry>,
    featured_places: Vec<Place>,
}

impl CuratedPlaceGeocoder {
    /// Build a geocoder over curated landmarks only (kept for focused unit tests).
    pub fn from_places_data(data: &PlacesData) -> Self {
        let entries = data
            .places()
            .iter()
            .map(|place| build_search_entry(place.clone(), true, true, CURATED_PRIORITY))
            .collect();
        let featured_places = data.featured_places().into_iter().cloned().collect();
        Self {
            entries,
            featured_places,
        }
    }

    /// Build a geocoder indexing curated landmarks PLUS deduplicated transit stops.
    pub fn from_places_and_network(data: &PlacesData, network: &TransitNetwork) -> Self {
        Self::from_places_network_and_kecamatan(data, network, &KecamatanData::empty())
    }

    /// Build Layer 1 geocoder indexing curated landmarks (`priority 100`), all 42 mainland
    /// *kecamatan* (`priority 82`), and deduplicated transit stops/halte/stations (`<=63`).
    pub fn from_places_network_and_kecamatan(
        data: &PlacesData,
        network: &TransitNetwork,
        kecamatan: &KecamatanData,
    ) -> Self {
        let mut entries: Vec<SearchEntry> = data
            .places()
            .iter()
            .map(|place| build_search_entry(place.clone(), true, true, CURATED_PRIORITY))
            .collect();

        // Index mainland DKI Jakarta kecamatan only (exclude Kepulauan Seribu islands).
        let mut mainland_kecs: Vec<_> = kecamatan
            .entries()
            .iter()
            .filter(|entry| !entry.is_island)
            .collect();
        mainland_kecs.sort_by(|a, b| a.id.cmp(&b.id));
        for entry in mainland_kecs {
            let mut aliases = vec![format!("Kecamatan {}", entry.name)];
            if let Some(extra) = entry.aliases.as_ref() {
                for alias in extra {
                    let trimmed = alias.trim();
                    if !trimmed.is_empty()
                        && !aliases.iter().any(|a| a.eq_ignore_ascii_case(trimmed))
                    {
                        aliases.push(trimmed.to_string());
                    }
                }
            }
            let place = Place {
                id: format!("kec-{}", entry.id),
                name: entry.name.clone(),
                aliases,
                category: PlaceCategory::Kecamatan,
                district: kota_to_english(&entry.kota, &entry.kota_label),
                coord: [entry.lng, entry.lat],
                sub_area: None,
                source: None,
            };
            entries.push(build_search_entry(place, false, true, KECAMATAN_PRIORITY));
        }

        // Deduplicate stops by normalized name + ~167m grid cell, keeping highest-priority stop.
        let mut best_by_cluster: HashMap<(String, i32, i32), (&Stop, u32)> = HashMap::new();
        for stop in network.stops() {
            let nn = normalize(&stop.name);
            if nn.is_empty() {
                continue;
            }
            let cx = (stop.coord[0] / STOP_DEDUPE_CELL_DEG).floor() as i32;
            let cy = (stop.coord[1] / STOP_DEDUPE_CELL_DEG).floor() as i32;
            let key = (nn, cx, cy);
            let priority = stop_priority(stop, network);
            match best_by_cluster.get_mut(&key) {
                Some((prev_stop, prev_priority)) => {
                    if priority > *prev_priority
                        || (priority == *prev_priority && stop.id < prev_stop.id)
                    {
                        *prev_stop = stop;
                        *prev_priority = priority;
                    }
                }
                None => {
                    best_by_cluster.insert(key, (stop, priority));
                }
            }
        }

        let mut clustered: Vec<(&Stop, u32, Option<String>)> = best_by_cluster
            .into_iter()
            .map(|((nn, _, _), (stop, priority))| (stop, priority, station_core_key(&nn)))
            .collect();
        clustered.sort_by(|(sa, pa, _), (sb, pb, _)| pb.cmp(pa).then_with(|| sa.id.cmp(&sb.id)));

        // Collapse near-duplicate station/halte variants sharing a normalized core within ~200m
        // (e.g. `Plaza St. Manggarai` & `St. Manggarai` collapse to `Stasiun Manggarai`).
        let mut kept_station_cores: HashMap<String, Vec<[f64; 2]>> = HashMap::new();
        for (stop, priority, core_opt) in clustered {
            if let Some(ref core) = core_opt {
                if let Some(coords) = kept_station_cores.get(core) {
                    if coords
                        .iter()
                        .any(|&c| haversine_meters(c, stop.coord) <= STATION_NEAR_DEDUPE_METERS)
                    {
                        continue;
                    }
                }
                kept_station_cores
                    .entry(core.clone())
                    .or_default()
                    .push(stop.coord);
            }
            let place = Place {
                id: format!("stop-{}", stop.id),
                name: stop.name.clone(),
                aliases: build_stop_aliases(stop, network),
                category: PlaceCategory::Station,
                district: stop.district.clone(),
                coord: stop.coord,
                sub_area: None,
                source: None,
            };
            entries.push(build_search_entry(place, false, true, priority));
        }

        let featured_places = data.featured_places().into_iter().cloned().collect();
        Self {
            entries,
            featured_places,
        }
    }

    fn featured(&self, limit: usize) -> Vec<Place> {
        self.featured_places.iter().take(limit).cloned().collect()
    }

    fn score_all(&self, query_ctx: &QueryContext) -> Vec<(u32, &SearchEntry)> {
        let mut scored: Vec<(u32, &SearchEntry)> = Vec::new();
        for entry in &self.entries {
            let score = score_entry(entry, query_ctx);
            if score > 0 {
                scored.push((score, entry));
            }
        }
        scored
    }
}

impl PlaceGeocoder for CuratedPlaceGeocoder {
    fn source_id(&self) -> &'static str {
        LAYER1_SOURCE_ID
    }

    fn is_unsolved_starter(&self) -> bool {
        true
    }

    fn search(&self, query: &str, limit: usize) -> Vec<Place> {
        let clamped_limit = limit.max(1);
        let Some(query_ctx) = QueryContext::from_raw(query) else {
            return self.featured(clamped_limit);
        };

        let mut scored = self.score_all(&query_ctx);
        scored.sort_by(|(sa, ea), (sb, eb)| compare_scored(*sa, ea, *sb, eb));

        let mut results = Vec::with_capacity(clamped_limit.min(scored.len()));
        let mut seen_names: HashSet<&str> = HashSet::new();
        let mut seen_station_cores: HashMap<&str, Vec<[f64; 2]>> = HashMap::new();
        for (_, entry) in scored {
            if !seen_names.insert(entry.norm_name.as_str()) {
                continue;
            }
            if is_near_duplicate_station(entry, &mut seen_station_cores) {
                continue;
            }
            results.push(entry.place.clone());
            if results.len() >= clamped_limit {
                break;
            }
        }
        results
    }
}

/// Hybrid Layer 1 (in-RAM curated + kecamatan + stops) + Layer 2 (read-only SQLite FTS5
/// Jakarta-wide places, streets, alleys, kelurahan, and POIs) geocoder.
pub struct HybridPlaceGeocoder {
    layer1: CuratedPlaceGeocoder,
    conn: Mutex<Connection>,
    total_count: u64,
}

impl HybridPlaceGeocoder {
    /// Open a read-only SQLite FTS5 database and validate the required DipJKT schema.
    pub fn open(layer1: CuratedPlaceGeocoder, db_path: &Path) -> Result<Self, String> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(db_path, flags)
            .map_err(|err| format!("open {} read-only: {err}", db_path.display()))?;

        let _ = conn.execute_batch(
            "PRAGMA query_only = ON; PRAGMA cache_size = -8000; PRAGMA mmap_size = 67108864;",
        );

        // Verify required schema tables exist and FTS5 module is functional.
        conn.prepare("SELECT rowid FROM places_fts LIMIT 0")
            .map_err(|err| format!("missing/invalid places_fts: {err}"))?;
        conn.prepare(
            "SELECT id, name, norm_name, category, district, sub_area, lat, lng, priority, source, aliases \
             FROM places LIMIT 0",
        )
        .map_err(|err| format!("missing/invalid places table: {err}"))?;

        let meta_count: Option<u64> = conn
            .query_row(
                "SELECT value FROM places_meta WHERE key = 'total_count'",
                [],
                |row| row.get::<_, String>(0),
            )
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok());

        let total_count = match meta_count {
            Some(c) => c,
            None => conn
                .query_row("SELECT COUNT(*) FROM places", [], |row| {
                    row.get::<_, u64>(0)
                })
                .map_err(|err| format!("count places rows: {err}"))?,
        };

        Ok(Self {
            layer1,
            conn: Mutex::new(conn),
            total_count,
        })
    }

    /// Open `db_path` if present and valid; otherwise log and fall back to Layer 1 gracefully.
    pub fn open_or_fallback(
        layer1: CuratedPlaceGeocoder,
        db_path: &Path,
    ) -> Arc<dyn PlaceGeocoder> {
        if !db_path.is_file() {
            tracing::info!(
                path = %db_path.display(),
                "Layer 2 places DB not found; using Layer 1 ({LAYER1_SOURCE_ID})"
            );
            return Arc::new(layer1);
        }

        match Self::open(layer1.clone(), db_path) {
            Ok(hybrid) => {
                tracing::info!(
                    path = %db_path.display(),
                    places_count = hybrid.total_count,
                    source = LAYER2_SOURCE_ID,
                    "loaded Layer 2 SQLite FTS5 places DB read-only"
                );
                Arc::new(hybrid)
            }
            Err(err) => {
                tracing::warn!(
                    path = %db_path.display(),
                    error = %err,
                    "failed to load Layer 2 places DB; falling back to Layer 1 ({LAYER1_SOURCE_ID})"
                );
                Arc::new(layer1)
            }
        }
    }

    fn query_fts(&self, query_ctx: &QueryContext) -> Vec<SearchEntry> {
        let Some(fts_expr) = build_fts_match_expr(query_ctx) else {
            return Vec::new();
        };

        let guard = match self.conn.lock() {
            Ok(g) => g,
            Err(_) => {
                tracing::warn!("Layer 2 places DB mutex poisoned; skipping FTS5 query");
                return Vec::new();
            }
        };

        let sql = "\
            WITH fts_hits AS ( \
                SELECT rowid, bm25(places_fts, 4.0, 2.0, 1.5, 1.0) AS rank \
                FROM places_fts \
                WHERE places_fts MATCH ?1 \
                ORDER BY rank \
                LIMIT ?2 \
            ) \
            SELECT p.id, p.name, p.category, p.district, p.sub_area, \
                   p.lat, p.lng, p.priority, p.source, p.aliases \
            FROM fts_hits h \
            JOIN places p ON p.rowid = h.rowid \
            ORDER BY h.rank";

        let mut stmt = match guard.prepare_cached(sql) {
            Ok(s) => s,
            Err(err) => {
                tracing::warn!(error = %err, "failed to prepare FTS5 search query");
                return Vec::new();
            }
        };

        let rows = match stmt.query_map(params![fts_expr, FTS_CANDIDATE_LIMIT as i64], |row| {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let category_raw: String = row.get(2)?;
            let district: String = row.get(3)?;
            let sub_area: String = row.get(4)?;
            let lat: f64 = row.get(5)?;
            let lng: f64 = row.get(6)?;
            let priority_i64: i64 = row.get(7)?;
            let source: String = row.get(8)?;
            let aliases_raw: String = row.get(9)?;
            Ok((
                id,
                name,
                category_raw,
                district,
                sub_area,
                lat,
                lng,
                priority_i64,
                source,
                aliases_raw,
            ))
        }) {
            Ok(r) => r,
            Err(err) => {
                tracing::warn!(error = %err, expr = %fts_expr, "FTS5 query execution failed");
                return Vec::new();
            }
        };

        let mut entries = Vec::new();
        for row in rows.flatten() {
            let (
                id,
                name,
                category_raw,
                district,
                sub_area,
                lat,
                lng,
                priority_i64,
                source,
                aliases_raw,
            ) = row;
            if !lat.is_finite() || !lng.is_finite() {
                continue;
            }
            let norm_check = normalize(&name);
            if norm_check.is_empty() {
                continue;
            }
            let sub_area_opt = {
                let t = sub_area.trim();
                (!t.is_empty()).then(|| t.to_string())
            };
            let source_opt = {
                let t = source.trim();
                (!t.is_empty()).then(|| t.to_string())
            };
            let priority = priority_i64.clamp(0, 99) as u32;
            let category = parse_place_category(&category_raw);
            let extra_alias_tokens: Vec<String> =
                aliases_raw.split_whitespace().map(str::to_string).collect();

            // Keep HTTP response Place.aliases empty for Layer 2 rows to avoid bloating payloads;
            // pass DB alias keywords into SearchEntry indexing only.
            let place = Place {
                id,
                name,
                aliases: Vec::new(),
                category,
                district,
                coord: [lng, lat],
                sub_area: sub_area_opt,
                source: source_opt,
            };
            entries.push(build_search_entry_with_extra_aliases(
                place,
                false,
                false,
                priority,
                &extra_alias_tokens,
            ));
        }

        entries
    }
}

impl PlaceGeocoder for HybridPlaceGeocoder {
    fn source_id(&self) -> &'static str {
        LAYER2_SOURCE_ID
    }

    fn is_unsolved_starter(&self) -> bool {
        false
    }

    fn places_count(&self) -> Option<u64> {
        Some(self.total_count)
    }

    fn search(&self, query: &str, limit: usize) -> Vec<Place> {
        let clamped_limit = limit.max(1);
        let Some(query_ctx) = QueryContext::from_raw(query) else {
            return self.layer1.featured(clamped_limit);
        };

        let l1_scored = self.layer1.score_all(&query_ctx);
        let mut l1_names: HashSet<&str> = HashSet::new();
        let mut l1_cells: HashSet<(&str, i32, i32)> = HashSet::new();
        let mut l1_station_cores: HashMap<&str, Vec<[f64; 2]>> = HashMap::new();

        let mut combined: Vec<(u32, &SearchEntry)> =
            Vec::with_capacity(l1_scored.len() + FTS_CANDIDATE_LIMIT);
        for (score, entry) in l1_scored {
            l1_names.insert(entry.norm_name.as_str());
            l1_cells.insert((
                entry.norm_name.as_str(),
                entry.cell_100m.0,
                entry.cell_100m.1,
            ));
            if let Some(core) = entry.station_core.as_deref() {
                l1_station_cores
                    .entry(core)
                    .or_default()
                    .push(entry.place.coord);
            }
            combined.push((score, entry));
        }

        let l2_entries = self.query_fts(&query_ctx);
        for entry in &l2_entries {
            // Layer 1 always wins on exact norm_name, same ~100m grid cell, or station core within ~200m.
            if l1_names.contains(entry.norm_name.as_str()) {
                continue;
            }
            if l1_cells.contains(&(
                entry.norm_name.as_str(),
                entry.cell_100m.0,
                entry.cell_100m.1,
            )) {
                continue;
            }
            if let Some(core) = entry.station_core.as_deref() {
                if let Some(coords) = l1_station_cores.get(core) {
                    if coords.iter().any(|&c| {
                        haversine_meters(c, entry.place.coord) <= STATION_NEAR_DEDUPE_METERS
                    }) {
                        continue;
                    }
                }
            }
            // Floor FTS5-matched hits at score 1 so multi-column FTS hits are retained if sparse.
            let score = score_entry(entry, &query_ctx).max(1);
            combined.push((score, entry));
        }

        combined.sort_by(|(sa, ea), (sb, eb)| compare_scored(*sa, ea, *sb, eb));

        let mut results = Vec::with_capacity(clamped_limit.min(combined.len()));
        let mut seen_l1_names: HashSet<&str> = HashSet::new();
        let mut seen_cells: HashSet<(&str, i32, i32)> = HashSet::new();
        let mut seen_l2_area: HashSet<(&str, &str, &str)> = HashSet::new();
        let mut seen_station_cores: HashMap<&str, Vec<[f64; 2]>> = HashMap::new();

        for (_, entry) in combined {
            let cell_key = (
                entry.norm_name.as_str(),
                entry.cell_100m.0,
                entry.cell_100m.1,
            );
            if entry.from_layer1 {
                if !seen_l1_names.insert(entry.norm_name.as_str()) {
                    continue;
                }
                seen_cells.insert(cell_key);
            } else {
                if !seen_cells.insert(cell_key) {
                    continue;
                }
                let area_key = (
                    entry.norm_name.as_str(),
                    entry.norm_district.as_str(),
                    entry.norm_sub_area.as_str(),
                );
                if !seen_l2_area.insert(area_key) {
                    continue;
                }
            }
            if is_near_duplicate_station(entry, &mut seen_station_cores) {
                continue;
            }
            results.push(entry.place.clone());
            if results.len() >= clamped_limit {
                break;
            }
        }

        results
    }
}

fn compare_scored(sa: u32, ea: &SearchEntry, sb: u32, eb: &SearchEntry) -> std::cmp::Ordering {
    sb.cmp(&sa)
        .then_with(|| eb.priority.cmp(&ea.priority))
        .then_with(|| eb.from_layer1.cmp(&ea.from_layer1))
        .then_with(|| ea.lower_name.cmp(&eb.lower_name))
        .then_with(|| ea.place.name.cmp(&eb.place.name))
        .then_with(|| ea.place.id.cmp(&eb.place.id))
}

fn parse_place_category(raw: &str) -> PlaceCategory {
    match raw.trim().to_ascii_lowercase().as_str() {
        "station" => PlaceCategory::Station,
        "mall" => PlaceCategory::Mall,
        "campus" => PlaceCategory::Campus,
        "office" => PlaceCategory::Office,
        "landmark" => PlaceCategory::Landmark,
        "neighborhood" => PlaceCategory::Neighborhood,
        "kecamatan" => PlaceCategory::Kecamatan,
        "kelurahan" => PlaceCategory::Kelurahan,
        "street" => PlaceCategory::Street,
        "alley" => PlaceCategory::Alley,
        _ => PlaceCategory::Poi,
    }
}

fn kota_to_english(kota: &str, fallback: &str) -> String {
    match kota.trim().to_ascii_lowercase().as_str() {
        "pusat" => "Central Jakarta".to_string(),
        "selatan" => "South Jakarta".to_string(),
        "barat" => "West Jakarta".to_string(),
        "timur" => "East Jakarta".to_string(),
        "utara" => "North Jakarta".to_string(),
        _ => fallback.to_string(),
    }
}

fn cell_100m(coord: [f64; 2]) -> (i32, i32) {
    (
        (coord[0] / MERGE_DEDUPE_CELL_DEG).floor() as i32,
        (coord[1] / MERGE_DEDUPE_CELL_DEG).floor() as i32,
    )
}

fn stop_priority(stop: &Stop, network: &TransitNetwork) -> u32 {
    let base = match stop.mode {
        TransitMode::Mrt => 60,
        TransitMode::Lrt => 55,
        TransitMode::Krl => 50,
        TransitMode::Tj => {
            let has_brt = stop
                .line_ids
                .iter()
                .any(|lid| network.line(lid).and_then(|l| l.tier.as_deref()) == Some("brt"));
            let has_cross = stop
                .line_ids
                .iter()
                .any(|lid| network.line(lid).and_then(|l| l.tier.as_deref()) == Some("cross"));
            if has_brt {
                40
            } else if has_cross {
                35
            } else {
                25
            }
        }
        TransitMode::Mikrotrans => 15,
        _ => 15,
    };
    if stop.is_interchange == Some(true) {
        base + 3
    } else {
        base
    }
}

fn mode_alias_token(mode: TransitMode) -> Option<&'static str> {
    match mode {
        TransitMode::Mrt => Some("MRT"),
        TransitMode::Lrt => Some("LRT"),
        TransitMode::Krl => Some("KRL"),
        TransitMode::Tj => Some("TJ"),
        TransitMode::Mikrotrans => Some("JAK"),
        _ => None,
    }
}

fn build_stop_aliases(stop: &Stop, network: &TransitNetwork) -> Vec<String> {
    let mut aliases = Vec::new();
    let mut seen = HashSet::new();
    let mut push_unique = |val: &str| {
        let key = normalize(val);
        if key.is_empty() || !seen.insert(key) {
            return;
        }
        aliases.push(val.to_string());
    };

    for lid in &stop.line_ids {
        if let Some(line) = network.line(lid) {
            if !line.code.is_empty() {
                push_unique(&line.code);
            }
        }
    }
    if let Some(token) = mode_alias_token(stop.mode) {
        push_unique(token);
    }
    aliases
}

fn build_search_entry(
    place: Place,
    is_curated: bool,
    from_layer1: bool,
    priority: u32,
) -> SearchEntry {
    build_search_entry_with_extra_aliases(place, is_curated, from_layer1, priority, &[])
}

fn build_search_entry_with_extra_aliases(
    place: Place,
    is_curated: bool,
    from_layer1: bool,
    priority: u32,
    extra_aliases: &[String],
) -> SearchEntry {
    let norm_name = normalize(&place.name);
    let canon_name = canonicalize_phrase(&norm_name, true);
    let norm_district = normalize(&place.district);
    let canon_district = canonicalize_phrase(&norm_district, false);
    let norm_sub_area = place.sub_area.as_deref().map(normalize).unwrap_or_default();
    let canon_sub_area = if norm_sub_area.is_empty() {
        String::new()
    } else {
        canonicalize_phrase(&norm_sub_area, true)
    };

    let norm_aliases: Vec<String> = place
        .aliases
        .iter()
        .map(|a| normalize(a))
        .filter(|a| !a.is_empty())
        .collect();
    // Do NOT apply `tj -> tanjung` to aliases so transit mode aliases (`TJ`, `TJ 1`) stay literal.
    let canon_aliases: Vec<String> = norm_aliases
        .iter()
        .map(|a| canonicalize_phrase(a, false))
        .collect();

    let mut token_set: HashSet<String> = HashSet::new();
    let mut haystack_tokens: Vec<String> = Vec::new();
    {
        let mut push_tok = |tok: &str| {
            if !tok.is_empty() && token_set.insert(tok.to_string()) {
                haystack_tokens.push(tok.to_string());
            }
        };

        // Name tokens: norm + canon only (matches `src/data/places.ts` 1:1).
        for tok in norm_name.split(' ') {
            push_tok(tok);
        }
        for tok in canon_name.split(' ') {
            push_tok(tok);
        }
    }
    let name_tokens = haystack_tokens.clone();

    {
        let mut push_tok = |tok: &str| {
            if !tok.is_empty() && token_set.insert(tok.to_string()) {
                haystack_tokens.push(tok.to_string());
            }
        };

        // Aliases (keep `tj` literal — never expand `TJ` -> `tanjung`).
        for alias in norm_aliases.iter().chain(canon_aliases.iter()) {
            for tok in alias.split(' ') {
                push_tok(tok);
            }
        }

        // Layer 2 DB keyword aliases (e.g. `cafe kafe kopi`, `jln jl jalan`).
        for raw_extra in extra_aliases {
            let norm_extra = normalize(raw_extra);
            for tok in norm_extra.split(' ') {
                push_tok(tok);
            }
        }

        // Sub-area tokens (Layer 2 kecamatan/kelurahan).
        if !norm_sub_area.is_empty() {
            for tok in norm_sub_area.split(' ').chain(canon_sub_area.split(' ')) {
                push_tok(tok);
            }
        }

        // District tokens + EN/ID/shorthand aliases (`south jakarta`, `jakarta selatan`, `jaksel`).
        for tok in norm_district.split(' ') {
            push_tok(tok);
        }
        for group in DISTRICT_GROUPS {
            if group
                .iter()
                .any(|&d| d == norm_district || d == canon_district)
            {
                for &variant in *group {
                    for tok in variant.split(' ') {
                        push_tok(tok);
                    }
                }
            }
        }
    }

    let lower_name = place.name.to_lowercase();
    let cell = cell_100m(place.coord);
    let station_core = station_core_key(&norm_name);
    let has_kiosk_token = contains_kiosk_token(&norm_name);
    let has_canon_diff = canon_name != norm_name
        || canon_district != norm_district
        || canon_sub_area != norm_sub_area
        || canon_aliases != norm_aliases;

    SearchEntry {
        place,
        is_curated,
        from_layer1,
        priority,
        lower_name,
        norm_name,
        canon_name,
        norm_district,
        canon_district,
        norm_sub_area,
        canon_sub_area,
        norm_aliases,
        canon_aliases,
        has_canon_diff,
        station_core,
        has_kiosk_token,
        name_tokens,
        haystack_tokens,
        cell_100m: cell,
    }
}

/// Canonical core station name for ~200m near-duplicate station/halte deduplication.
/// Returns `None` unless the normalized name contains a station qualifier token so malls
/// like `Plaza Indonesia` or `Plaza Senayan` are never collapsed.
fn station_core_key(norm_name: &str) -> Option<String> {
    let tokens: Vec<&str> = norm_name.split(' ').filter(|t| !t.is_empty()).collect();
    if !tokens.iter().any(|t| STATION_INDICATOR_TOKENS.contains(t)) {
        return None;
    }
    let core_parts: Vec<&str> = tokens
        .into_iter()
        .filter(|t| !STATION_STRIP_TOKENS.contains(t))
        .collect();
    if core_parts.is_empty() {
        return None;
    }
    Some(core_parts.join(" "))
}

fn is_near_duplicate_station<'a>(
    entry: &'a SearchEntry,
    seen_station_cores: &mut HashMap<&'a str, Vec<[f64; 2]>>,
) -> bool {
    let Some(core) = entry.station_core.as_deref() else {
        return false;
    };
    if let Some(coords) = seen_station_cores.get(core) {
        if coords
            .iter()
            .any(|&c| haversine_meters(c, entry.place.coord) <= STATION_NEAR_DEDUPE_METERS)
        {
            return true;
        }
    }
    seen_station_cores
        .entry(core)
        .or_default()
        .push(entry.place.coord);
    false
}

fn contains_kiosk_token(norm_text: &str) -> bool {
    let tokens: Vec<&str> = norm_text.split(' ').filter(|t| !t.is_empty()).collect();
    for (i, tok) in tokens.iter().enumerate() {
        if KIOSK_POI_TOKENS.contains(tok) {
            return true;
        }
        if *tok == "circle" && tokens.get(i + 1) == Some(&"k") {
            return true;
        }
    }
    false
}

/// For 1–2 char queries (`gg`, `ps`, `st`, `rs`, `jl`), require exact token or word-prefix
/// matching so inner substrings (`gg` inside `anggrek`/`manggarai`) never false-match.
fn contains_match(text: &str, q: &str) -> bool {
    if q.len() <= 2 {
        text.split(' ').any(|tok| tok.starts_with(q))
    } else {
        text.contains(q)
    }
}

fn is_boosted_authority(entry: &SearchEntry) -> bool {
    entry.is_curated
        || entry.place.category == PlaceCategory::Kecamatan
        || (entry.place.category == PlaceCategory::Station && entry.priority >= 50)
}

/// Normalize text to lowercase ASCII alphanumeric words with single spaces,
/// folding common Latin-1 diacritics (matching SQLite FTS5 `remove_diacritics 2`).
pub fn normalize(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut last_was_space = true;

    for ch in value.chars() {
        let folded = fold_ascii_char(ch);
        if folded.is_ascii_alphanumeric() {
            out.push(folded);
            last_was_space = false;
        } else if !last_was_space {
            out.push(' ');
            last_was_space = true;
        }
    }

    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn fold_ascii_char(ch: char) -> char {
    let lower = ch.to_ascii_lowercase();
    if lower.is_ascii() {
        return lower;
    }
    match ch {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'À' | 'Á' | 'Â' | 'Ã' | 'Ä' | 'Å' => 'a',
        'è' | 'é' | 'ê' | 'ë' | 'È' | 'É' | 'Ê' | 'Ë' => 'e',
        'ì' | 'í' | 'î' | 'ï' | 'Ì' | 'Í' | 'Î' | 'Ï' => 'i',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' => 'o',
        'ù' | 'ú' | 'û' | 'ü' | 'Ù' | 'Ú' | 'Û' | 'Ü' => 'u',
        'ç' | 'Ç' => 'c',
        'ñ' | 'Ñ' => 'n',
        'ý' | 'ÿ' | 'Ý' => 'y',
        _ => ' ',
    }
}

fn canonicalize_phrase(norm: &str, include_tj: bool) -> String {
    canonicalize_phrase_with_rules(norm, PHRASE_CANON_RULES, include_tj)
}

fn canonicalize_phrase_with_rules(
    norm: &str,
    rules: &[(&[&str], &str)],
    include_tj: bool,
) -> String {
    let tokens: Vec<&str> = norm.split(' ').filter(|t| !t.is_empty()).collect();
    if tokens.is_empty() {
        return String::new();
    }

    let mut out_parts: Vec<&str> = Vec::with_capacity(tokens.len() + 2);
    let mut i = 0;
    while i < tokens.len() {
        let mut matched_phrase = false;
        for (pattern, canon) in rules {
            let plen = pattern.len();
            if i + plen <= tokens.len() && &tokens[i..i + plen] == *pattern {
                out_parts.push(canon);
                i += plen;
                matched_phrase = true;
                break;
            }
        }
        if matched_phrase {
            continue;
        }

        let tok = tokens[i];
        let mut mapped = tok;
        for (group, canon) in SINGLE_SYNONYM_GROUPS {
            if group.contains(&tok) {
                mapped = canon;
                break;
            }
        }
        if include_tj && mapped == tok && TJ_SYNONYM_GROUP.contains(&tok) {
            mapped = "tanjung";
        }
        out_parts.push(mapped);
        i += 1;
    }

    out_parts.join(" ")
}

struct QueryContext {
    q: String,
    canon_q: String,
    q_tokens: Vec<String>,
    canon_tokens: Vec<String>,
    is_pure_district: bool,
    query_has_kiosk_token: bool,
}

fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => &s[..byte_idx],
        None => s,
    }
}

impl QueryContext {
    fn from_raw(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let capped = truncate_chars(trimmed, MAX_SEARCH_QUERY_CHARS);
        let q = normalize(capped);
        if q.is_empty() {
            return None;
        }
        let canon_q = canonicalize_phrase(&q, true);
        let q_tokens: Vec<String> = q
            .split(' ')
            .filter(|t| !t.is_empty())
            .take(MAX_LAYER1_QUERY_TOKENS)
            .map(str::to_string)
            .collect();
        let canon_tokens: Vec<String> = canon_q
            .split(' ')
            .filter(|t| !t.is_empty())
            .take(MAX_LAYER1_QUERY_TOKENS)
            .map(str::to_string)
            .collect();
        let is_pure_district = is_pure_district_query(&q);
        let query_has_kiosk_token = contains_kiosk_token(&q);
        Some(Self {
            q,
            canon_q,
            q_tokens,
            canon_tokens,
            is_pure_district,
            query_has_kiosk_token,
        })
    }
}

/// Multi-word and shorthand phrase replacements (non-district) used for FTS5 query expansion.
/// District tokens (`jaksel`, `jakpus`, etc.) are ALREADY pre-expanded in `places_fts.district_search`,
/// so skipping district expansion avoids scanning `"jakarta"` across all 200k+ rows.
const NON_DISTRICT_PHRASE_RULES: &[(&[&str], &str)] = &[
    (&["rumah", "sakit", "umum", "daerah"], "rumah sakit"),
    (&["rumah", "sakit", "umum", "pusat"], "rumah sakit"),
    (&["rumah", "sakit", "umum"], "rumah sakit"),
    (&["rumah", "sakit"], "rumah sakit"),
    (&["rsup"], "rumah sakit"),
    (&["rsud"], "rumah sakit"),
    (&["rsu"], "rumah sakit"),
    (&["rs"], "rumah sakit"),
    (&["sma", "negeri"], "sma negeri"),
    (&["sman"], "sma negeri"),
    (&["smp", "negeri"], "smp negeri"),
    (&["smpn"], "smp negeri"),
    (&["smk", "negeri"], "smk negeri"),
    (&["smkn"], "smk negeri"),
    (&["sd", "negeri"], "sd negeri"),
    (&["sdn"], "sd negeri"),
];

/// Build a safe, injection-proof SQLite FTS5 `MATCH` expression from normalized query tokens.
/// Every token is double-quoted (`"tok"*` for len >= 2, `"tok"` for len == 1), neutralizing
/// FTS5 operators (`OR`, `AND`, `NOT`, `NEAR`, quotes, `*`, `-`, `:`, parens, emojis).
fn build_fts_match_expr(ctx: &QueryContext) -> Option<String> {
    let raw_clause = build_fts_clause(&ctx.q_tokens)?;
    let fts_canon = canonicalize_phrase_with_rules(&ctx.q, NON_DISTRICT_PHRASE_RULES, true);
    let expr = if fts_canon != ctx.q {
        let fts_canon_tokens: Vec<String> = fts_canon
            .split(' ')
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .collect();
        match build_fts_clause(&fts_canon_tokens) {
            Some(canon_clause) if canon_clause != raw_clause => {
                format!("({raw_clause}) OR ({canon_clause})")
            }
            _ => raw_clause,
        }
    } else {
        raw_clause
    };

    // Pure district-only queries (`jaksel`, `jakpus`, `south jakarta`, etc.) match 30k-58k
    // rows in `district_search`; scope FTS5 to name/aliases/sub_area so bm25 stays <5ms while
    // Layer 1 already surfaces curated landmarks & kecamatan in that district.
    if ctx.is_pure_district {
        Some(format!("{{norm_name aliases sub_area}} : ({expr})"))
    } else {
        Some(expr)
    }
}

fn is_pure_district_query(norm_q: &str) -> bool {
    DISTRICT_GROUPS.iter().any(|group| group.contains(&norm_q))
}

fn build_fts_clause(tokens: &[String]) -> Option<String> {
    let limited: Vec<&String> = tokens.iter().take(MAX_FTS_QUERY_TOKENS).collect();
    if limited.is_empty() {
        return None;
    }
    let mut parts = Vec::with_capacity(limited.len());
    for tok in limited {
        let mut variants: Vec<&str> = vec![tok.as_str()];
        for (group, _) in SINGLE_SYNONYM_GROUPS {
            if group.contains(&tok.as_str()) {
                for &syn in *group {
                    if !variants.contains(&syn) {
                        variants.push(syn);
                    }
                }
            }
        }
        if TJ_SYNONYM_GROUP.contains(&tok.as_str()) {
            for &syn in TJ_SYNONYM_GROUP {
                if !variants.contains(&syn) {
                    variants.push(syn);
                }
            }
        }
        variants.sort_unstable();

        if variants.len() == 1 {
            parts.push(format_fts_term(variants[0]));
        } else {
            let joined = variants
                .into_iter()
                .map(format_fts_term)
                .collect::<Vec<_>>()
                .join(" OR ");
            parts.push(format!("({joined})"));
        }
    }
    Some(parts.join(" AND "))
}

fn format_fts_term(tok: &str) -> String {
    if tok.len() >= 2 {
        format!("\"{tok}\"*")
    } else {
        format!("\"{tok}\"")
    }
}

/// Bounded Damerau-Levenshtein (Optimal String Alignment) distance with early exit.
/// Adjacent transpositions (`ab` <-> `ba`) count as 1 edit. Inputs are pure ASCII from `normalize`.
/// Uses zero-allocation stack buffers for typical Jakarta tokens (`len <= 63`).
pub fn damerau_levenshtein(a: &str, b: &str, max_edits: usize) -> usize {
    if a == b {
        return 0;
    }
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let m = ab.len();
    let n = bb.len();
    if m.abs_diff(n) > max_edits {
        return max_edits + 1;
    }
    if n < 64 {
        let mut prev_prev = [0usize; 64];
        let mut prev = [0usize; 64];
        let mut curr = [0usize; 64];
        for (j, slot) in prev.iter_mut().enumerate().take(n + 1) {
            *slot = j;
        }
        return damerau_levenshtein_inner(
            ab,
            bb,
            max_edits,
            &mut prev_prev[..=n],
            &mut prev[..=n],
            &mut curr[..=n],
        );
    }

    let mut prev_prev = vec![0usize; n + 1];
    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0usize; n + 1];
    damerau_levenshtein_inner(ab, bb, max_edits, &mut prev_prev, &mut prev, &mut curr)
}

fn damerau_levenshtein_inner<'a>(
    ab: &[u8],
    bb: &[u8],
    max_edits: usize,
    mut prev_prev: &'a mut [usize],
    mut prev: &'a mut [usize],
    mut curr: &'a mut [usize],
) -> usize {
    let m = ab.len();
    let n = bb.len();
    for i in 1..=m {
        curr[0] = i;
        let mut row_min = curr[0];
        for j in 1..=n {
            let cost = usize::from(ab[i - 1] != bb[j - 1]);
            let mut val = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
            if i > 1 && j > 1 && ab[i - 1] == bb[j - 2] && ab[i - 2] == bb[j - 1] {
                val = val.min(prev_prev[j - 2] + 1);
            }
            curr[j] = val;
            if val < row_min {
                row_min = val;
            }
        }
        if row_min > max_edits {
            return max_edits + 1;
        }
        std::mem::swap(&mut prev_prev, &mut prev);
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[n]
}

fn score_entry(entry: &SearchEntry, ctx: &QueryContext) -> u32 {
    // Pure district queries (`jakpus`, `jaksel`, etc.) disable multi-token fallback so
    // `"central jakarta"` never splits across `"Central Park"` + `"West Jakarta"`.
    let allow_token_fallback = !ctx.is_pure_district;
    let raw_base = score_pass(entry, &ctx.q, &ctx.q_tokens, false, allow_token_fallback);
    let base = if ctx.canon_q != ctx.q || entry.has_canon_diff {
        raw_base.max(score_pass(
            entry,
            &ctx.canon_q,
            &ctx.canon_tokens,
            true,
            allow_token_fallback,
        ))
    } else {
        raw_base
    };
    if base == 0 {
        return 0;
    }
    let score = if entry.is_curated { base + 15 } else { base };
    if !entry.is_curated
        && entry.place.category == PlaceCategory::Poi
        && entry.has_kiosk_token
        && !ctx.query_has_kiosk_token
    {
        score.saturating_sub(KIOSK_POI_PENALTY).max(1)
    } else {
        score
    }
}

fn score_pass(
    entry: &SearchEntry,
    q: &str,
    q_tokens: &[String],
    is_canon: bool,
    allow_token_fallback: bool,
) -> u32 {
    let penalty = u32::from(is_canon);
    let name = if is_canon {
        &entry.canon_name
    } else {
        &entry.norm_name
    };
    let aliases = if is_canon {
        &entry.canon_aliases
    } else {
        &entry.norm_aliases
    };
    let district = if is_canon {
        &entry.canon_district
    } else {
        &entry.norm_district
    };
    let sub_area = if is_canon {
        &entry.canon_sub_area
    } else {
        &entry.norm_sub_area
    };

    if aliases.iter().any(|a| a == q) {
        100 - penalty
    } else if name == q {
        99 - penalty
    } else if name.starts_with(q) {
        90 - penalty
    } else if aliases.iter().any(|a| a.starts_with(q)) {
        85 - penalty
    } else if contains_match(name, q) {
        75 - penalty
    } else if aliases.iter().any(|a| contains_match(a, q)) {
        70 - penalty
    } else if !sub_area.is_empty() && contains_match(sub_area, q) {
        40 - penalty
    } else if contains_match(district, q) {
        38 - penalty
    } else if !allow_token_fallback {
        0
    } else {
        let mut matched = 0usize;
        let mut token_bonus = 0u32;
        let mut had_dist1_name_fuzzy = false;

        for qt in q_tokens {
            if entry
                .name_tokens
                .iter()
                .any(|ht| ht.starts_with(qt.as_str()))
            {
                matched += 1;
                token_bonus += 18;
                continue;
            }
            if entry
                .haystack_tokens
                .iter()
                .any(|ht| ht.starts_with(qt.as_str()))
            {
                matched += 1;
                token_bonus += 10;
                continue;
            }
            let q_len = qt.len();
            if q_len >= 4 {
                let max_edits = if q_len >= 6 { 2 } else { 1 };
                let best_name_dist = entry
                    .name_tokens
                    .iter()
                    .filter(|ht| ht.len() >= 3 && q_len.abs_diff(ht.len()) <= max_edits)
                    .map(|ht| damerau_levenshtein(qt, ht, max_edits))
                    .filter(|&d| d <= max_edits)
                    .min();
                if let Some(dist) = best_name_dist {
                    matched += 1;
                    if dist <= 1 {
                        token_bonus += 16;
                        had_dist1_name_fuzzy = true;
                    } else {
                        token_bonus += 12;
                    }
                    continue;
                }
                let best_hay_dist = entry
                    .haystack_tokens
                    .iter()
                    .filter(|ht| ht.len() >= 3 && q_len.abs_diff(ht.len()) <= max_edits)
                    .map(|ht| damerau_levenshtein(qt, ht, max_edits))
                    .filter(|&d| d <= max_edits)
                    .min();
                if let Some(dist) = best_hay_dist {
                    matched += 1;
                    token_bonus += if dist <= 1 { 8 } else { 6 };
                }
            }
        }

        let q_len_u32 = q_tokens.len() as u32;
        if matched == q_tokens.len() && matched > 0 {
            let start_bonus = q_tokens
                .first()
                .filter(|first| {
                    entry.norm_name.starts_with(first.as_str())
                        || entry.canon_name.starts_with(first.as_str())
                })
                .map_or(0, |_| 4);
            let authority_boost = if had_dist1_name_fuzzy && is_boosted_authority(entry) {
                DIST1_AUTHORITY_BOOST
            } else {
                0
            };
            let scaled = (token_bonus * 2) / q_len_u32;
            (35 + scaled + start_bonus + authority_boost).saturating_sub(penalty)
        } else if matched > 0 {
            let scaled = (token_bonus * 2) / q_len_u32;
            scaled.saturating_sub(penalty).max(1)
        } else {
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::PlacesPayload;

    fn sample_geocoder() -> CuratedPlaceGeocoder {
        let places = vec![
            Place {
                id: "place-gi".to_string(),
                name: "Grand Indonesia".to_string(),
                aliases: vec!["gi".to_string(), "grand indo".to_string()],
                category: PlaceCategory::Mall,
                district: "Central Jakarta".to_string(),
                coord: [106.8208, -6.1950],
                sub_area: None,
                source: None,
            },
            Place {
                id: "place-pim".to_string(),
                name: "Pondok Indah Mall (PIM)".to_string(),
                aliases: vec!["pim".to_string(), "pondok indah".to_string()],
                category: PlaceCategory::Mall,
                district: "South Jakarta".to_string(),
                coord: [106.7839, -6.2655],
                sub_area: None,
                source: None,
            },
            Place {
                id: "place-kokas".to_string(),
                name: "Kota Kasablanka".to_string(),
                aliases: vec!["kokas".to_string(), "casablanca".to_string()],
                category: PlaceCategory::Mall,
                district: "South Jakarta".to_string(),
                coord: [106.8424, -6.2244],
                sub_area: None,
                source: None,
            },
            Place {
                id: "place-monas".to_string(),
                name: "Monas".to_string(),
                aliases: vec!["monumen nasional".to_string()],
                category: PlaceCategory::Landmark,
                district: "Central Jakarta".to_string(),
                coord: [106.8272, -6.1754],
                sub_area: None,
                source: None,
            },
        ];
        let data = PlacesData::from_payload(PlacesPayload {
            version: "1.0.0".to_string(),
            places,
            featured_place_ids: vec!["place-gi".to_string(), "place-pim".to_string()],
            quick_trips: vec![],
        });
        CuratedPlaceGeocoder::from_places_data(&data)
    }

    fn create_fixture_places_db(path: &Path) {
        let conn = Connection::open(path).expect("create fixture db");
        conn.execute_batch(
            "CREATE TABLE places_meta (key TEXT PRIMARY KEY, value TEXT);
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
             CREATE VIRTUAL TABLE places_fts USING fts5(
                 norm_name, aliases, sub_area, district_search,
                 content='', tokenize='unicode61 remove_diacritics 2'
             );
             INSERT INTO places_meta (key, value) VALUES
                 ('version', 'jakarta-fts5-v1'),
                 ('total_count', '6');",
        )
        .expect("create schema");

        struct FixtureRow {
            id: &'static str,
            name: &'static str,
            norm_name: &'static str,
            category: &'static str,
            district: &'static str,
            sub_area: &'static str,
            lat: f64,
            lng: f64,
            priority: i64,
            source: &'static str,
            aliases: &'static str,
            district_search: &'static str,
        }

        let rows = [
            FixtureRow {
                id: "osm-gi-dup",
                name: "Grand Indonesia",
                norm_name: "grand indonesia",
                category: "mall",
                district: "Central Jakarta",
                sub_area: "Tanah Abang",
                lat: -6.19505,
                lng: 106.82085,
                priority: 74,
                source: "osm+overture",
                aliases: "mall plaza",
                district_search: "central jakarta jakarta pusat jakpus",
            },
            FixtureRow {
                id: "osm-sman49-dup",
                name: "SMAN 49",
                norm_name: "sman 49",
                category: "poi",
                district: "South Jakarta",
                sub_area: "Jagakarsa",
                lat: -6.32470,
                lng: 106.81982,
                priority: 62,
                source: "osm",
                aliases: "sman sma negeri sekolah",
                district_search: "south jakarta jakarta selatan jaksel",
            },
            FixtureRow {
                id: "osm-sman49-jkt",
                name: "SMAN 49 Jakarta",
                norm_name: "sman 49 jakarta",
                category: "poi",
                district: "South Jakarta",
                sub_area: "Jagakarsa",
                lat: -6.32490,
                lng: 106.81960,
                priority: 62,
                source: "osm+overture",
                aliases: "sman sma negeri school sekolah",
                district_search: "south jakarta jakarta selatan jaksel",
            },
            FixtureRow {
                id: "osm-jl-kemanggisan",
                name: "Jalan Kemanggisan Utama",
                norm_name: "jalan kemanggisan utama",
                category: "street",
                district: "West Jakarta",
                sub_area: "Palmerah",
                lat: -6.1912,
                lng: 106.7918,
                priority: 40,
                source: "osm",
                aliases: "jalan jl jln",
                district_search: "west jakarta jakarta barat jakbar",
            },
            FixtureRow {
                id: "osm-gg-buntu-1",
                name: "Gang Buntu",
                norm_name: "gang buntu",
                category: "alley",
                district: "Central Jakarta",
                sub_area: "Menteng",
                lat: -6.1980,
                lng: 106.8350,
                priority: 26,
                source: "osm",
                aliases: "gang gg",
                district_search: "central jakarta jakarta pusat jakpus",
            },
            FixtureRow {
                id: "ov-kopi-fixture",
                name: "Kopi Tuku Kemang",
                norm_name: "kopi tuku kemang",
                category: "poi",
                district: "South Jakarta",
                sub_area: "Mampang Prapatan",
                lat: -6.2602,
                lng: 106.8140,
                priority: 52,
                source: "overture",
                aliases: "cafe kafe kopi coffee",
                district_search: "south jakarta jakarta selatan jaksel",
            },
        ];

        for row in rows {
            conn.execute(
                "INSERT INTO places (id, name, norm_name, category, district, sub_area, lat, lng, priority, source, aliases)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    row.id,
                    row.name,
                    row.norm_name,
                    row.category,
                    row.district,
                    row.sub_area,
                    row.lat,
                    row.lng,
                    row.priority,
                    row.source,
                    row.aliases
                ],
            )
            .expect("insert place");
            let rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO places_fts (rowid, norm_name, aliases, sub_area, district_search)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    rowid,
                    row.norm_name,
                    row.aliases,
                    row.sub_area.to_ascii_lowercase(),
                    row.district_search
                ],
            )
            .expect("insert fts");
        }
        conn.execute("INSERT INTO places_fts(places_fts) VALUES('optimize')", [])
            .expect("optimize fts");
    }

    #[test]
    fn alias_exact_and_case_insensitive_matching() {
        let geo = sample_geocoder();
        assert_eq!(geo.search("GI", 5)[0].id, "place-gi");
        assert_eq!(geo.search("pim", 5)[0].id, "place-pim");
        assert_eq!(geo.search("Kokas", 5)[0].id, "place-kokas");
    }

    #[test]
    fn damerau_levenshtein_handles_transpositions() {
        assert_eq!(damerau_levenshtein("moans", "monas", 1), 1);
        assert_eq!(damerau_levenshtein("indonseia", "indonesia", 2), 1);
        assert_eq!(damerau_levenshtein("bundran", "bundaran", 2), 1);

        let geo = sample_geocoder();
        assert_eq!(geo.search("moans", 5)[0].id, "place-monas");
        assert_eq!(geo.search("grand indonseia", 5)[0].id, "place-gi");
        assert_eq!(geo.search("kasablnka", 5)[0].id, "place-kokas");

        let featured = geo.search("   ", 1);
        assert_eq!(featured.len(), 1);
        assert_eq!(featured[0].id, "place-gi");

        let punct = geo.search("!!!", 2);
        assert_eq!(punct.len(), 2);
        assert_eq!(punct[0].id, "place-gi");
    }

    #[test]
    fn full_layer1_abbreviations_kecamatan_and_ranking() {
        let data_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let places = PlacesData::load_from_dir(&data_dir).expect("load places");
        let network = TransitNetwork::load_from_dir(&data_dir).expect("load network");
        let kecamatan = KecamatanData::load_from_dir(&data_dir).expect("load kecamatan");
        assert_eq!(kecamatan.mainland_count(), 42);

        let geo =
            CuratedPlaceGeocoder::from_places_network_and_kecamatan(&places, &network, &kecamatan);
        assert_eq!(geo.source_id(), LAYER1_SOURCE_ID);
        assert!(geo.is_unsolved_starter());

        // Curated landmarks remain #1 ahead of stops and kecamatan
        assert_eq!(geo.search("GI", 5)[0].id, "place-gi");
        assert_eq!(geo.search("PIM", 5)[0].id, "place-pim");
        assert_eq!(geo.search("Kokas", 5)[0].id, "place-kokas");
        assert_eq!(geo.search("manggari", 5)[0].id, "place-manggarai");
        assert_eq!(geo.search("moans", 5)[0].id, "place-monas");
        assert_eq!(geo.search("grand indonseia", 5)[0].id, "place-gi");
        let bundaran_hits = geo.search("bundran hi", 8);
        assert!(
            bundaran_hits.iter().any(|p| p.name.contains("Bundaran HI")
                || p.aliases
                    .iter()
                    .any(|a| a.to_ascii_lowercase().contains("bundaran hi"))),
            "expected Bundaran HI hit for 'bundran hi', got {:?}",
            bundaran_hits.iter().map(|p| &p.name).collect::<Vec<_>>()
        );

        // All 42 mainland kecamatan indexed; islands excluded
        let jagakarsa = geo.search("jagakarsa", 5);
        assert_eq!(jagakarsa[0].id, "kec-jaksel-jagakarsa");
        assert_eq!(jagakarsa[0].category, PlaceCategory::Kecamatan);
        let menteng = geo.search("menteng", 5);
        assert_eq!(menteng[0].id, "place-menteng");
        assert!(menteng
            .iter()
            .any(|p| p.id == "kec-jakpus-menteng" && p.category == PlaceCategory::Kecamatan));
        let seribu = geo.search("kepulauan seribu utara", 5);
        assert!(seribu.iter().all(|p| p.id != "kec-seribu-utara"));

        // SMAN 49 vs Sbr. SMAN 49 bidirectional expansion & ranking
        let sman49 = geo.search("sman 49", 5);
        assert_eq!(sman49[0].name, "SMAN 49");
        assert!(sman49.iter().any(|p| p.name == "Sbr. SMAN 49"));

        let sman49_long = geo.search("sma negeri 49", 5);
        assert_eq!(sman49_long[0].name, "SMAN 49");

        let sman49_jaksel = geo.search("sman 49 jaksel", 5);
        assert_eq!(sman49_jaksel[0].name, "SMAN 49");

        for q in ["sbr sman 49", "seberang sman 49", "across sman 49"] {
            let hits = geo.search(q, 5);
            assert!(!hits.is_empty(), "empty hits for '{q}'");
            assert_eq!(
                hits[0].name,
                "Sbr. SMAN 49",
                "expected Sbr. SMAN 49 #1 for '{q}', got {:?}",
                hits.iter().map(|h| &h.name).collect::<Vec<_>>()
            );
        }

        // District EN/ID/shorthand tokenization
        let mall_south = geo.search("mall south", 10);
        assert!(!mall_south.is_empty());
        assert_eq!(mall_south[0].district, "South Jakarta");
        assert!(mall_south[0].name.to_ascii_lowercase().contains("mall"));
        assert!(mall_south.iter().any(|p| p.id == "place-pim"));

        let jaksel = geo.search("jaksel", 10);
        assert!(!jaksel.is_empty());
        assert_eq!(jaksel[0].district, "South Jakarta");
        assert!(jaksel[0].name.to_ascii_lowercase().contains("jaksel"));

        let south_jakarta = geo.search("south jakarta", 10);
        assert!(!south_jakarta.is_empty());
        assert_eq!(south_jakarta[0].district, "South Jakarta");
        assert!(south_jakarta.iter().any(|p| p.id.starts_with("place-")));

        // Pure district alias must not split across cross-kota name + district (`jakpus` != West Jakarta `Central Park`)
        let jakpus = geo.search("jakpus", 10);
        assert!(!jakpus.is_empty());
        assert!(jakpus.iter().all(|p| p.id != "place-central-park"));
        assert_eq!(jakpus[0].district, "Central Jakarta");

        // Parity regression: `jln sudirman` ranks SCBD ahead of Kemang Raya (`jl kemang` not expanded)
        let jln_sudirman = geo.search("jln sudirman", 10);
        let scbd_idx = jln_sudirman.iter().position(|p| p.id == "place-scbd");
        let kemang_idx = jln_sudirman.iter().position(|p| p.id == "place-kemang");
        if let (Some(si), Some(ki)) = (scbd_idx, kemang_idx) {
            assert!(
                si < ki,
                "expected SCBD before Kemang Raya on 'jln sudirman', got {:?}",
                jln_sudirman.iter().map(|p| &p.name).collect::<Vec<_>>()
            );
        }

        // Abbreviations: jln/jalan, gg/gang, ps/pasar, st/stasiun, rs/rumah sakit, tj/tanjung
        assert!(!geo.search("gg sumur", 5).is_empty());
        assert_eq!(
            geo.search("gang sumur", 5)[0].name,
            geo.search("gg sumur", 5)[0].name
        );
        assert_eq!(geo.search("st tebet", 5)[0].name, "Stasiun Tebet");
        assert_eq!(geo.search("ps minggu", 5)[0].name, "Pasar Minggu");
        assert_eq!(geo.search("tj priok", 5)[0].name, "Tanjung Priok");
        assert_eq!(geo.search("tanjung priok", 5)[0].name, "Tanjung Priok");
        let jln_hits = geo.search("jln", 10);
        let jalan_hits = geo.search("jalan", 10);
        assert!(!jln_hits.is_empty());
        assert_eq!(jln_hits[0].name, jalan_hits[0].name);

        // Transit alias `TJ 1` remains intact!
        let tj1 = geo.search("TJ 1", 8);
        assert!(!tj1.is_empty());
        assert!(tj1
            .iter()
            .any(|p| p.aliases.iter().any(|a| a == "TJ 1" || a == "TJ")));
    }

    #[test]
    fn hybrid_fts5_merges_dedupes_sanitizes_and_falls_back() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("jakarta_places.db");
        create_fixture_places_db(&db_path);

        let data_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let places = PlacesData::load_from_dir(&data_dir).expect("load places");
        let network = TransitNetwork::load_from_dir(&data_dir).expect("load network");
        let kecamatan = KecamatanData::load_from_dir(&data_dir).expect("load kecamatan");
        let layer1 =
            CuratedPlaceGeocoder::from_places_network_and_kecamatan(&places, &network, &kecamatan);

        // Missing DB falls back cleanly to Layer 1
        let missing =
            HybridPlaceGeocoder::open_or_fallback(layer1.clone(), &dir.path().join("nope.db"));
        assert_eq!(missing.source_id(), LAYER1_SOURCE_ID);
        assert!(missing.is_unsolved_starter());
        assert_eq!(missing.places_count(), None);

        // Real FTS5 fixture DB loads read-only
        let hybrid = HybridPlaceGeocoder::open(layer1, &db_path).expect("open hybrid");
        assert_eq!(hybrid.source_id(), LAYER2_SOURCE_ID);
        assert!(!hybrid.is_unsolved_starter());
        assert_eq!(hybrid.places_count(), Some(6));

        // Curated Layer 1 wins duplicate tie against Layer 2 Grand Indonesia
        let gi = hybrid.search("grand indonesia", 5);
        assert_eq!(gi[0].id, "place-gi");
        assert_eq!(
            gi.iter()
                .filter(|p| normalize(&p.name) == "grand indonesia")
                .count(),
            1
        );

        // Layer 1 stop wins duplicate tie against Layer 2 SMAN 49; SMAN 49 Jakarta still surfaces
        let sman49 = hybrid.search("sman 49", 5);
        assert_eq!(sman49[0].id, "stop-mik-b05268p");
        assert_eq!(
            sman49
                .iter()
                .filter(|p| normalize(&p.name) == "sman 49")
                .count(),
            1
        );
        assert!(sman49.iter().any(|p| p.id == "osm-sman49-jkt"));
        assert!(sman49.iter().any(|p| p.name == "Sbr. SMAN 49"));

        // Layer 2-only street/alley/POI resolve with abbreviation expansion + subArea + source
        let jl = hybrid.search("jln kemanggisan", 10);
        let jl_fixture = jl
            .iter()
            .find(|p| p.id == "osm-jl-kemanggisan")
            .expect("expected Layer 2 osm-jl-kemanggisan for 'jln kemanggisan'");
        assert_eq!(jl_fixture.category, PlaceCategory::Street);
        assert_eq!(jl_fixture.sub_area.as_deref(), Some("Palmerah"));
        assert_eq!(jl_fixture.source.as_deref(), Some("osm"));

        let gg = hybrid.search("gg buntu", 5);
        assert_eq!(gg[0].id, "osm-gg-buntu-1");
        assert_eq!(gg[0].category, PlaceCategory::Alley);
        assert_eq!(gg[0].sub_area.as_deref(), Some("Menteng"));

        let kopi = hybrid.search("kopi kemang", 5);
        assert_eq!(kopi[0].id, "ov-kopi-fixture");
        assert_eq!(kopi[0].category, PlaceCategory::Poi);

        // FTS5 special-character & injection safety (never panics or errors)
        for tricky in [
            "",
            "   ",
            "'",
            "\" OR 1=1",
            "NEAR(a b)",
            "test*---",
            "(((",
            "foo:bar ^baz",
            "NOT AND OR NEAR",
            "🍜",
        ] {
            let _ = hybrid.search(tricky, 10);
        }

        // Invalid non-SQLite file falls back cleanly
        let bad_path = dir.path().join("corrupt.db");
        std::fs::write(&bad_path, b"not a sqlite db").expect("write corrupt file");
        let layer1_again =
            CuratedPlaceGeocoder::from_places_network_and_kecamatan(&places, &network, &kecamatan);
        let fallback = HybridPlaceGeocoder::open_or_fallback(layer1_again, &bad_path);
        assert_eq!(fallback.source_id(), LAYER1_SOURCE_ID);
        assert!(fallback.is_unsolved_starter());
    }

    #[test]
    fn huge_query_string_is_truncated_on_char_boundary_and_token_capped() {
        let huge_ascii = "rs ".repeat(1400); // ~4.2 KiB, expands each "rs" -> "rumah sakit"
        let ctx = QueryContext::from_raw(&huge_ascii).expect("bounded ctx");
        assert!(ctx.q.len() <= MAX_SEARCH_QUERY_CHARS);
        assert_eq!(ctx.q_tokens.len(), MAX_LAYER1_QUERY_TOKENS);
        assert_eq!(ctx.canon_tokens.len(), MAX_LAYER1_QUERY_TOKENS);

        // Multi-byte UTF-8 boundary must never panic.
        let huge_utf8 = "🍜café ".repeat(700);
        let utf8_ctx = QueryContext::from_raw(&huge_utf8).expect("utf8 ctx");
        assert!(utf8_ctx.q.chars().count() <= MAX_SEARCH_QUERY_CHARS);
        assert!(utf8_ctx.q_tokens.len() <= MAX_LAYER1_QUERY_TOKENS);
        assert!(utf8_ctx.canon_tokens.len() <= MAX_LAYER1_QUERY_TOKENS);

        let geo = sample_geocoder();
        let hits = geo.search(&huge_ascii, 5);
        assert!(hits.len() <= 5);
    }

    #[test]
    fn phase2_search_parity_hospitals_aliases_two_char_typos_and_dedup() {
        let data_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let places = PlacesData::load_from_dir(&data_dir).expect("load places");
        let network = TransitNetwork::load_from_dir(&data_dir).expect("load network");
        let kecamatan = KecamatanData::load_from_dir(&data_dir).expect("load kecamatan");
        let geo =
            CuratedPlaceGeocoder::from_places_network_and_kecamatan(&places, &network, &kecamatan);

        // 1. Curated aliases & new landmarks
        assert_eq!(geo.search("blokm", 5)[0].id, "place-blok-m");
        let pik = geo.search("pik", 5);
        assert_eq!(pik[0].id, "place-pik");
        assert_eq!(pik[0].district, "North Jakarta");
        assert_eq!(geo.search("pantai indah kapuk", 5)[0].id, "place-pik");
        assert_eq!(geo.search("rscm", 5)[0].id, "place-rscm");
        assert_eq!(geo.search("rs cipto", 5)[0].id, "place-rscm");

        // 2. Hospital abbreviation equivalence (rs <-> rsup / rsud / rsu)
        // `place-rsup-fatmawati` intentionally omits `"rs fatmawati"` from aliases so this
        // verifies canonical equivalence directly.
        for q in [
            "rs fatmawati",
            "rsup fatmawati",
            "rsud fatmawati",
            "rsu fatmawati",
            "rumah sakit fatmawati",
        ] {
            let hits = geo.search(q, 5);
            assert_eq!(
                hits[0].id,
                "place-rsup-fatmawati",
                "expected RSUP Fatmawati #1 for '{q}', got {:?}",
                hits.iter().map(|p| &p.name).collect::<Vec<_>>()
            );
        }
        assert_eq!(
            geo.search("rs persahabatan", 5)[0].name,
            "RSUP Persahabatan"
        );
        assert_eq!(geo.search("rs tarakan", 5)[0].name, "RSUD Tarakan");
        assert_eq!(geo.search("rs dr euis", 5)[0].name, "RSU Dr Euis");

        // 3. No 2-char inner-substring false positives (gg, ps, st, rs, jl)
        let gg_hits = geo.search("gg", 25);
        assert!(!gg_hits.is_empty(), "expected actual Gg./Gang hits");
        assert!(
            gg_hits.iter().all(|p| {
                let n = normalize(&p.name);
                n.split(' ').any(|t| t.starts_with("gg")) || n.contains("gang")
            }),
            "unexpected non-gg/gang hit in {:?}",
            gg_hits.iter().map(|p| &p.name).collect::<Vec<_>>()
        );
        assert!(gg_hits.iter().all(|p| p.id != "place-binus"));
        assert!(gg_hits.iter().all(|p| p.id != "place-taman-anggrek"));
        assert!(gg_hits.iter().all(|p| p.id != "place-manggarai"));

        let st_hits = geo.search("st", 25);
        assert!(!st_hits.is_empty());
        assert!(st_hits.iter().all(|p| p.id != "place-istiqlal"));

        let rs_hits = geo.search("rs", 25);
        assert!(!rs_hits.is_empty());
        assert!(rs_hits.iter().all(|p| p.id != "place-trisakti"));

        // 4. Typo ranking boost for curated landmarks, major stations, and kecamatan
        let bundarn = geo.search("bundarn hi", 5);
        assert_eq!(
            bundarn[0].id,
            "stop-mrt-bundaran-hi",
            "expected Bundaran HI #1 for 'bundarn hi', got {:?}",
            bundarn.iter().map(|p| (&p.id, &p.name)).collect::<Vec<_>>()
        );
        let mangarai = geo.search("mangarai", 5);
        assert_eq!(
            mangarai[0].id,
            "place-manggarai",
            "expected Stasiun Manggarai #1 for 'mangarai', got {:?}",
            mangarai
                .iter()
                .map(|p| (&p.id, &p.name))
                .collect::<Vec<_>>()
        );
        let kemayran = geo.search("kemayran", 5);
        assert_eq!(
            kemayran[0].id,
            "kec-jakpus-kemayoran",
            "expected Kemayoran #1 for 'kemayran', got {:?}",
            kemayran
                .iter()
                .map(|p| (&p.id, &p.name))
                .collect::<Vec<_>>()
        );

        // 5. Station core normalization & Layer 1 near-duplicate collapsing
        assert_eq!(
            station_core_key("stasiun manggarai").as_deref(),
            Some("manggarai")
        );
        assert_eq!(
            station_core_key("plaza st manggarai").as_deref(),
            Some("manggarai")
        );
        assert_eq!(
            station_core_key("st ka manggarai").as_deref(),
            Some("manggarai")
        );
        assert_eq!(
            station_core_key("halte transjakarta manggarai").as_deref(),
            Some("manggarai")
        );
        assert_eq!(
            station_core_key("stasiun manggarai jakarta").as_deref(),
            Some("manggarai")
        );
        assert_eq!(
            station_core_key("sbr st manggarai").as_deref(),
            Some("sbr manggarai")
        );
        assert_eq!(station_core_key("plaza indonesia"), None);
        assert_eq!(station_core_key("plaza senayan"), None);

        let st_manggarai = geo.search("stasiun manggarai", 10);
        assert_eq!(st_manggarai[0].id, "place-manggarai");
        assert!(
            st_manggarai
                .iter()
                .all(|p| p.id != "stop-tj-g00639" && p.id != "stop-mik-b06543p"),
            "expected near-duplicate Plaza St./St. Manggarai collapsed, got {:?}",
            st_manggarai
                .iter()
                .map(|p| (&p.id, &p.name))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn hybrid_station_dedup_and_kiosk_deranking() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("station_kiosk.db");
        let conn = Connection::open(&db_path).expect("create db");
        conn.execute_batch(
            "CREATE TABLE places_meta (key TEXT PRIMARY KEY, value TEXT);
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
             CREATE VIRTUAL TABLE places_fts USING fts5(
                 norm_name, aliases, sub_area, district_search,
                 content='', tokenize='unicode61 remove_diacritics 2'
             );
             INSERT INTO places_meta (key, value) VALUES
                 ('version', 'jakarta-fts5-v1'),
                 ('total_count', '7');",
        )
        .expect("schema");

        let rows = [
            (
                "osm-st-ka-manggarai",
                "St. KA Manggarai",
                "st ka manggarai",
                "station",
                -6.20990,
                106.85050,
                70i64,
            ),
            (
                "osm-tj-manggarai",
                "Halte Transjakarta Manggarai",
                "halte transjakarta manggarai",
                "station",
                -6.21020,
                106.85080,
                68i64,
            ),
            (
                "osm-manggarai-west",
                "Stasiun Manggarai Barat",
                "stasiun manggarai barat",
                "station",
                -6.21250,
                106.84700,
                60i64,
            ),
            (
                "osm-lawson-manggarai",
                "Lawson Stasiun Manggarai",
                "lawson stasiun manggarai",
                "poi",
                -6.20985,
                106.85025,
                55i64,
            ),
            (
                "osm-kfc-manggarai",
                "KFC Stasiun Manggarai",
                "kfc stasiun manggarai",
                "poi",
                -6.20982,
                106.85022,
                54i64,
            ),
            (
                "osm-musala-manggarai",
                "Musala Stasiun Manggarai",
                "musala stasiun manggarai",
                "poi",
                -6.20981,
                106.85021,
                53i64,
            ),
            (
                "osm-alfamart-manggarai",
                "Alfamart Stasiun Manggarai",
                "alfamart stasiun manggarai",
                "poi",
                -6.20988,
                106.85028,
                52i64,
            ),
        ];

        for (id, name, norm_name, category, lat, lng, priority) in rows {
            conn.execute(
                "INSERT INTO places (id, name, norm_name, category, district, sub_area, lat, lng, priority, source, aliases)
                 VALUES (?1, ?2, ?3, ?4, 'South Jakarta', 'Tebet', ?5, ?6, ?7, 'osm', '')",
                params![id, name, norm_name, category, lat, lng, priority],
            )
            .expect("insert");
            let rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO places_fts (rowid, norm_name, aliases, sub_area, district_search)
                 VALUES (?1, ?2, '', 'tebet', 'south jakarta jakarta selatan jaksel')",
                params![rowid, norm_name],
            )
            .expect("insert fts");
        }
        conn.execute("INSERT INTO places_fts(places_fts) VALUES('optimize')", [])
            .expect("optimize");

        let data_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let places = PlacesData::load_from_dir(&data_dir).expect("load places");
        let network = TransitNetwork::load_from_dir(&data_dir).expect("load network");
        let kecamatan = KecamatanData::load_from_dir(&data_dir).expect("load kecamatan");
        let layer1 =
            CuratedPlaceGeocoder::from_places_network_and_kecamatan(&places, &network, &kecamatan);
        let hybrid = HybridPlaceGeocoder::open(layer1, &db_path).expect("open hybrid");

        let hits = hybrid.search("stasiun manggarai", 10);
        assert_eq!(hits[0].id, "place-manggarai");
        assert!(
            hits.iter()
                .all(|p| p.id != "osm-st-ka-manggarai" && p.id != "osm-tj-manggarai"),
            "expected Layer 2 near-duplicate station variants collapsed, got {:?}",
            hits.iter().map(|p| (&p.id, &p.name)).collect::<Vec<_>>()
        );

        let west_idx = hits
            .iter()
            .position(|p| p.id == "osm-manggarai-west")
            .expect("expected real station Stasiun Manggarai Barat");
        for kiosk_id in [
            "osm-lawson-manggarai",
            "osm-kfc-manggarai",
            "osm-musala-manggarai",
            "osm-alfamart-manggarai",
        ] {
            if let Some(kiosk_idx) = hits.iter().position(|p| p.id == kiosk_id) {
                assert!(
                    west_idx < kiosk_idx,
                    "expected real station before kiosk {kiosk_id}, got {:?}",
                    hits.iter().map(|p| (&p.id, &p.name)).collect::<Vec<_>>()
                );
            }
        }

        // Explicit kiosk query must not penalize the requested brand
        let lawson = hybrid.search("lawson manggarai", 5);
        assert_eq!(lawson[0].id, "osm-lawson-manggarai");
    }
}
