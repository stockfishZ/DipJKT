use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::Path;

use crate::geo::{haversine_meters, is_coord_in_jakarta_bounds, is_finite_coord};
use crate::models::{
    JakartaRegionId, KecamatanEntry, KecamatanPayload, Place, PlacesPayload, QuickTrip, Stop,
    TransitLine, TransitNetworkPayload,
};

pub const SAME_KOTA_TIE_BREAK_BONUS_M: f64 = 250.0;

/// Normalize a kecamatan name for case/whitespace-insensitive allowlist matching.
pub fn normalize_kecamatan_name(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase()
}

/// Canonical 44 DKI Jakarta kecamatan dataset (42 mainland + 2 Kepulauan Seribu flagged `isIsland`).
#[derive(Debug, Clone)]
pub struct KecamatanData {
    entries: Vec<KecamatanEntry>,
    by_id: HashMap<String, usize>,
    mainland_indices: Vec<usize>,
    /// Normalized uppercase name/alias -> `(canonical uppercase name, optional mainland kota)`.
    dki_allowlist: HashMap<String, (String, Option<JakartaRegionId>)>,
}

impl KecamatanData {
    pub fn empty() -> Self {
        Self {
            entries: Vec::new(),
            by_id: HashMap::new(),
            mainland_indices: Vec::new(),
            dki_allowlist: HashMap::new(),
        }
    }

    pub fn from_payload(payload: KecamatanPayload) -> Self {
        let mut by_id = HashMap::with_capacity(payload.kecamatan.len());
        let mut mainland_indices = Vec::with_capacity(payload.mainland_count);
        let mut dki_allowlist = HashMap::with_capacity(payload.kecamatan.len() * 2);

        for (i, entry) in payload.kecamatan.iter().enumerate() {
            by_id.insert(entry.id.clone(), i);
            if !entry.is_island {
                mainland_indices.push(i);
            }
            let canonical = normalize_kecamatan_name(&entry.name);
            let kota = entry.kota_region_id();
            dki_allowlist.insert(canonical.clone(), (canonical.clone(), kota));
            if let Some(aliases) = entry.aliases.as_ref() {
                for alias in aliases {
                    let norm_alias = normalize_kecamatan_name(alias);
                    if !norm_alias.is_empty() {
                        dki_allowlist.insert(norm_alias, (canonical.clone(), kota));
                    }
                }
            }
        }

        Self {
            entries: payload.kecamatan,
            by_id,
            mainland_indices,
            dki_allowlist,
        }
    }

    pub fn load_from_dir(data_dir: &Path) -> Result<Self, DataError> {
        let path = data_dir.join("jakarta_kecamatan.json");
        let raw = fs::read_to_string(&path).map_err(|source| DataError::Io {
            path: path.display().to_string(),
            source,
        })?;
        let payload: KecamatanPayload =
            serde_json::from_str(&raw).map_err(|source| DataError::Parse {
                path: path.display().to_string(),
                source,
            })?;
        Ok(Self::from_payload(payload))
    }

    /// Load `jakarta_kecamatan.json` if present, otherwise return an empty dataset (for minimal tests).
    pub fn load_optional_from_dir(data_dir: &Path) -> Self {
        let path = data_dir.join("jakarta_kecamatan.json");
        if !path.is_file() {
            tracing::warn!(path = %path.display(), "jakarta_kecamatan.json not found; using empty fallback");
            return Self::empty();
        }
        match Self::load_from_dir(data_dir) {
            Ok(data) => data,
            Err(err) => {
                tracing::warn!(error = %err, "failed to load jakarta_kecamatan.json; using empty fallback");
                Self::empty()
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn entries(&self) -> &[KecamatanEntry] {
        &self.entries
    }

    pub fn mainland_count(&self) -> usize {
        self.mainland_indices.len()
    }

    pub fn get(&self, id: &str) -> Option<&KecamatanEntry> {
        self.by_id.get(id).and_then(|&i| self.entries.get(i))
    }

    pub fn get_mainland(&self, id: &str) -> Option<&KecamatanEntry> {
        let entry = self.get(id)?;
        (!entry.is_island).then_some(entry)
    }

    /// Match a raw kecamatan string (name or alias) strictly against the DKI Jakarta allowlist.
    pub fn match_dki_kecamatan(&self, raw: &str) -> Option<(String, Option<JakartaRegionId>)> {
        let norm = normalize_kecamatan_name(raw);
        if norm.is_empty() {
            return None;
        }
        self.dki_allowlist.get(&norm).cloned()
    }

    /// Nearest mainland Core DKI Jakarta kecamatan for `(lat, lng)`.
    /// When `preferred_kota` is supplied, applies a `-250m` same-kota tie-break bonus.
    pub fn nearest_kecamatan(
        &self,
        lat: f64,
        lng: f64,
        preferred_kota: Option<JakartaRegionId>,
    ) -> Option<&KecamatanEntry> {
        if !lat.is_finite() || !lng.is_finite() || self.mainland_indices.is_empty() {
            return None;
        }
        let mut best: Option<&KecamatanEntry> = None;
        let mut best_score = f64::INFINITY;
        for &idx in &self.mainland_indices {
            let entry = &self.entries[idx];
            let dist = haversine_meters([lng, lat], [entry.lng, entry.lat]);
            let bonus = match preferred_kota {
                Some(pk) if entry.kota_region_id() == Some(pk) => SAME_KOTA_TIE_BREAK_BONUS_M,
                _ => 0.0,
            };
            let score = dist - bonus;
            if score < best_score {
                best_score = score;
                best = Some(entry);
            }
        }
        best
    }
}

#[derive(Debug)]
pub enum DataError {
    Io {
        path: String,
        source: std::io::Error,
    },
    Parse {
        path: String,
        source: serde_json::Error,
    },
    Validation(Vec<String>),
}

impl fmt::Display for DataError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { path, source } => write!(f, "failed to read {path}: {source}"),
            Self::Parse { path, source } => write!(f, "failed to parse {path}: {source}"),
            Self::Validation(issues) => {
                write!(f, "canonical data validation failed: {}", issues.join("; "))
            }
        }
    }
}

impl std::error::Error for DataError {}

/// In-memory canonical transit network with precomputed O(1) lookup indices.
#[derive(Debug, Clone)]
pub struct TransitNetwork {
    pub payload: TransitNetworkPayload,
    pub stop_by_id: HashMap<String, usize>,
    pub line_by_id: HashMap<String, usize>,
    pub crowded_hub_ids: HashSet<String>,
}

/// In-memory canonical places dataset.
#[derive(Debug, Clone)]
pub struct PlacesData {
    pub payload: PlacesPayload,
    pub place_by_id: HashMap<String, usize>,
}

impl TransitNetwork {
    pub fn from_payload(payload: TransitNetworkPayload) -> Self {
        let stop_by_id = payload
            .stops
            .iter()
            .enumerate()
            .map(|(i, s)| (s.id.clone(), i))
            .collect();
        let line_by_id = payload
            .lines
            .iter()
            .enumerate()
            .map(|(i, l)| (l.id.clone(), i))
            .collect();
        let crowded_hub_ids = payload.crowded_hub_ids.iter().cloned().collect();
        Self {
            payload,
            stop_by_id,
            line_by_id,
            crowded_hub_ids,
        }
    }

    pub fn load_from_dir(data_dir: &Path) -> Result<Self, DataError> {
        let path = data_dir.join("transit_network.json");
        let raw = fs::read_to_string(&path).map_err(|source| DataError::Io {
            path: path.display().to_string(),
            source,
        })?;
        let payload: TransitNetworkPayload =
            serde_json::from_str(&raw).map_err(|source| DataError::Parse {
                path: path.display().to_string(),
                source,
            })?;
        let network = Self::from_payload(payload);
        network.validate()?;
        Ok(network)
    }

    pub fn stop(&self, id: &str) -> Option<&Stop> {
        self.stop_by_id
            .get(id)
            .and_then(|&i| self.payload.stops.get(i))
    }

    pub fn line(&self, id: &str) -> Option<&TransitLine> {
        self.line_by_id
            .get(id)
            .and_then(|&i| self.payload.lines.get(i))
    }

    pub fn stops(&self) -> &[Stop] {
        &self.payload.stops
    }

    pub fn lines(&self) -> &[TransitLine] {
        &self.payload.lines
    }

    /// Validate network invariants before serving traffic.
    pub fn validate(&self) -> Result<(), DataError> {
        let mut issues = Vec::new();

        if self.payload.stops.is_empty() {
            issues.push("transit_network.json contains zero stops".to_string());
        }
        if self.payload.lines.is_empty() {
            issues.push("transit_network.json contains zero lines".to_string());
        }

        // Duplicate stop IDs + bounds + finite coords + orphan check
        let mut seen_stops = HashSet::new();
        let mut referenced_by_lines = HashSet::new();

        for stop in &self.payload.stops {
            if !seen_stops.insert(stop.id.as_str()) {
                issues.push(format!("duplicate stop id '{}'", stop.id));
            }
            if !is_finite_coord(stop.coord) {
                issues.push(format!("stop '{}' has non-finite coord", stop.id));
            } else if !is_coord_in_jakarta_bounds(stop.coord) {
                issues.push(format!(
                    "stop '{}' coord [{}, {}] is outside Jakarta bounds",
                    stop.id, stop.coord[0], stop.coord[1]
                ));
            }
            if stop.line_ids.is_empty() {
                issues.push(format!(
                    "stop '{}' has empty lineIds (orphan stop)",
                    stop.id
                ));
            }
        }

        // Lines: duplicates, stopIds refs, path validity, loop closure, operating hours
        let mut seen_lines = HashSet::new();
        for line in &self.payload.lines {
            if !seen_lines.insert(line.id.as_str()) {
                issues.push(format!("duplicate line id '{}'", line.id));
            }
            if line.stop_ids.len() < 2 {
                issues.push(format!("line '{}' has fewer than 2 stops", line.id));
            }
            if !line.operating_hours.open.is_finite() || !line.operating_hours.close.is_finite() {
                issues.push(format!("line '{}' has non-finite operatingHours", line.id));
            }
            if let Some(fpk) = line.fare_per_km_idr {
                if !fpk.is_finite() || fpk < 0.0 {
                    issues.push(format!("line '{}' has invalid farePerKmIdr", line.id));
                }
            }

            for sid in &line.stop_ids {
                referenced_by_lines.insert(sid.as_str());
                match self.stop(sid) {
                    None => issues.push(format!(
                        "line '{}' references missing stop id '{}'",
                        line.id, sid
                    )),
                    Some(stop) => {
                        if !stop.line_ids.iter().any(|lid| lid == &line.id) {
                            issues.push(format!(
                                "stop '{}' missing back-reference to line '{}'",
                                stop.id, line.id
                            ));
                        }
                    }
                }
            }

            if line.paths.is_empty() || line.paths[0].len() < 2 {
                issues.push(format!("line '{}' missing usable primary path", line.id));
            } else {
                for (p_idx, path) in line.paths.iter().enumerate() {
                    for &pt in path {
                        if !is_finite_coord(pt) {
                            issues.push(format!(
                                "line '{}' path[{p_idx}] contains non-finite coord",
                                line.id
                            ));
                        } else if !is_coord_in_jakarta_bounds(pt) {
                            issues.push(format!(
                                "line '{}' path[{p_idx}] coord [{}, {}] outside Jakarta bounds",
                                line.id, pt[0], pt[1]
                            ));
                        }
                    }
                }
                // Any line flagged `isLoop=true` (whether Mikrotrans or KRL loop) must close cleanly.
                // Out-and-back GTFS Mikrotrans corridors keep `isLoop=false` and need no closing chord.
                if line.is_loop == Some(true) {
                    let primary = &line.paths[0];
                    if let (Some(&first), Some(&last)) = (primary.first(), primary.last()) {
                        if haversine_meters(first, last) > 200.0 {
                            issues.push(format!(
                                "loop line '{}' primary path is not closed ({:.0}m gap)",
                                line.id,
                                haversine_meters(first, last)
                            ));
                        }
                    }
                }
            }
        }

        for stop in &self.payload.stops {
            if !referenced_by_lines.contains(stop.id.as_str()) {
                issues.push(format!("stop '{}' is not referenced by any line", stop.id));
            }
        }

        for hid in &self.payload.crowded_hub_ids {
            if !self.stop_by_id.contains_key(hid) {
                issues.push(format!("crowdedHubIds references unknown stop id '{hid}'"));
            }
        }

        if issues.is_empty() {
            Ok(())
        } else {
            Err(DataError::Validation(issues))
        }
    }
}

impl PlacesData {
    pub fn from_payload(payload: PlacesPayload) -> Self {
        let place_by_id = payload
            .places
            .iter()
            .enumerate()
            .map(|(i, p)| (p.id.clone(), i))
            .collect();
        Self {
            payload,
            place_by_id,
        }
    }

    pub fn load_from_dir(data_dir: &Path) -> Result<Self, DataError> {
        let path = data_dir.join("places.json");
        let raw = fs::read_to_string(&path).map_err(|source| DataError::Io {
            path: path.display().to_string(),
            source,
        })?;
        let payload: PlacesPayload =
            serde_json::from_str(&raw).map_err(|source| DataError::Parse {
                path: path.display().to_string(),
                source,
            })?;
        let data = Self::from_payload(payload);
        data.validate()?;
        Ok(data)
    }

    pub fn places(&self) -> &[Place] {
        &self.payload.places
    }

    pub fn featured_places(&self) -> Vec<&Place> {
        self.payload
            .featured_place_ids
            .iter()
            .filter_map(|id| {
                self.place_by_id
                    .get(id)
                    .and_then(|&i| self.payload.places.get(i))
            })
            .collect()
    }

    pub fn quick_trips(&self) -> &[QuickTrip] {
        &self.payload.quick_trips
    }

    pub fn validate(&self) -> Result<(), DataError> {
        let mut issues = Vec::new();
        if self.payload.places.is_empty() {
            issues.push("places.json contains zero places".to_string());
        }

        let mut seen = HashSet::new();
        for p in &self.payload.places {
            if !seen.insert(p.id.as_str()) {
                issues.push(format!("duplicate place id '{}'", p.id));
            }
            if !is_finite_coord(p.coord) || !is_coord_in_jakarta_bounds(p.coord) {
                issues.push(format!(
                    "place '{}' coord [{}, {}] is invalid or outside Jakarta bounds",
                    p.id, p.coord[0], p.coord[1]
                ));
            }
        }

        for fid in &self.payload.featured_place_ids {
            if !self.place_by_id.contains_key(fid) {
                issues.push(format!("featuredPlaceIds references unknown place '{fid}'"));
            }
        }

        for qt in &self.payload.quick_trips {
            if !is_coord_in_jakarta_bounds(qt.origin.coord) {
                issues.push(format!(
                    "quickTrip '{}' origin outside Jakarta bounds",
                    qt.id
                ));
            }
            if !is_coord_in_jakarta_bounds(qt.destination.coord) {
                issues.push(format!(
                    "quickTrip '{}' destination outside Jakarta bounds",
                    qt.id
                ));
            }
        }

        if issues.is_empty() {
            Ok(())
        } else {
            Err(DataError::Validation(issues))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{LocalizedText, OperatingHours, TransitMode};

    fn sample_valid_network() -> TransitNetwork {
        let s1 = Stop {
            id: "s1".to_string(),
            name: "Stop One".to_string(),
            mode: TransitMode::Mikrotrans,
            coord: [106.80, -6.24],
            district: "South Jakarta".to_string(),
            line_ids: vec!["jak-test".to_string()],
            is_interchange: Some(true),
        };
        let s2 = Stop {
            id: "s2".to_string(),
            name: "Stop Two".to_string(),
            mode: TransitMode::Mikrotrans,
            coord: [106.81, -6.25],
            district: "South Jakarta".to_string(),
            line_ids: vec!["jak-test".to_string()],
            is_interchange: None,
        };
        let line = TransitLine {
            id: "jak-test".to_string(),
            code: "JAK T".to_string(),
            name: "Test Loop".to_string(),
            mode: TransitMode::Mikrotrans,
            color: "#D97706".to_string(),
            is_loop: Some(true),
            one_way: Some(true),
            operating_hours: OperatingHours {
                open: 5.0,
                close: 22.0,
                is_24h: None,
            },
            headway_min: [8, 20],
            base_fare_idr: 0,
            fare_per_km_idr: None,
            paths: vec![vec![
                [106.80, -6.24],
                [106.81, -6.25],
                [106.82, -6.24],
                [106.80, -6.24],
            ]],
            stop_ids: vec!["s1".to_string(), "s2".to_string()],
            direction_note: Some(LocalizedText::new("One-way", "Satu arah")),
            tier: Some("mikrotrans".to_string()),
            source: Some("osm-curated".to_string()),
        };
        TransitNetwork::from_payload(TransitNetworkPayload {
            version: "1.0.0".to_string(),
            updated_at: "2026-12-28".to_string(),
            lines: vec![line],
            stops: vec![s1, s2],
            crowded_hub_ids: vec!["s1".to_string()],
        })
    }

    #[test]
    fn valid_network_passes_validation() {
        let net = sample_valid_network();
        assert!(net.validate().is_ok());
    }

    #[test]
    fn unclosed_mikrotrans_loop_fails_validation() {
        let mut net = sample_valid_network();
        net.payload.lines[0].paths[0].pop();
        let err = net.validate().unwrap_err().to_string();
        assert!(err.contains("not closed"), "unexpected error: {err}");
    }

    #[test]
    fn orphan_stop_and_bad_bounds_fail_validation() {
        let mut net = sample_valid_network();
        net.payload.stops.push(Stop {
            id: "orphan".to_string(),
            name: "Nowhere".to_string(),
            mode: TransitMode::Mrt,
            coord: [107.50, -6.90],
            district: "Bandung".to_string(),
            line_ids: vec![],
            is_interchange: None,
        });
        let err = net.validate().unwrap_err().to_string();
        assert!(err.contains("outside Jakarta bounds"));
        assert!(err.contains("orphan stop"));
    }
}
