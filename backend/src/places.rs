use std::collections::{HashMap, HashSet};

use crate::data::{PlacesData, TransitNetwork};
use crate::models::{Place, PlaceCategory, Stop, TransitMode};

const STOP_DEDUPE_CELL_DEG: f64 = 0.0015; // ~167m cell at Jakarta latitude (-6.2)

/// Pluggable geocoding interface so future Photon/OSM or commercial Jakarta
/// place search providers can slot in without changing HTTP route handlers
/// (see `[UNSOLVED]` Jakarta place search in PRD.md).
pub trait PlaceGeocoder: Send + Sync {
    fn source_id(&self) -> &'static str;
    fn is_unsolved_starter(&self) -> bool;
    fn search(&self, query: &str, limit: usize) -> Vec<Place>;
}

#[derive(Debug, Clone)]
struct SearchEntry {
    place: Place,
    is_curated: bool,
    priority: u32,
    lower_name: String,
    norm_name: String,
    norm_district: String,
    norm_aliases: Vec<String>,
    haystack_tokens: Vec<String>,
}

/// Curated offline/starter Jakarta landmark + deduplicated transit stop/halte geocoder
/// matching `src/data/places.ts` byte-for-byte.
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
            .map(|place| build_search_entry(place.clone(), true, 100))
            .collect();
        let featured_places = data.featured_places().into_iter().cloned().collect();
        Self {
            entries,
            featured_places,
        }
    }

    /// Build a geocoder indexing all curated landmarks PLUS deduplicated real transit
    /// stops, halte, and stations from `TransitNetwork`.
    pub fn from_places_and_network(data: &PlacesData, network: &TransitNetwork) -> Self {
        let mut entries: Vec<SearchEntry> = data
            .places()
            .iter()
            .map(|place| build_search_entry(place.clone(), true, 100))
            .collect();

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

        let mut clustered: Vec<(&Stop, u32)> = best_by_cluster.into_values().collect();
        // Sort deterministically before insertion so memory layout is reproducible.
        clustered.sort_by(|(sa, _), (sb, _)| sa.id.cmp(&sb.id));

        for (stop, priority) in clustered {
            let place = Place {
                id: format!("stop-{}", stop.id),
                name: stop.name.clone(),
                aliases: build_stop_aliases(stop, network),
                category: PlaceCategory::Station,
                district: stop.district.clone(),
                coord: stop.coord,
            };
            entries.push(build_search_entry(place, false, priority));
        }

        let featured_places = data.featured_places().into_iter().cloned().collect();
        Self {
            entries,
            featured_places,
        }
    }
}

impl PlaceGeocoder for CuratedPlaceGeocoder {
    fn source_id(&self) -> &'static str {
        "curated-starter-v1"
    }

    fn is_unsolved_starter(&self) -> bool {
        true
    }

    fn search(&self, query: &str, limit: usize) -> Vec<Place> {
        let clamped_limit = limit.max(1);
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return self
                .featured_places
                .iter()
                .take(clamped_limit)
                .cloned()
                .collect();
        }

        let q = normalize(trimmed);
        if q.is_empty() {
            return self
                .featured_places
                .iter()
                .take(clamped_limit)
                .cloned()
                .collect();
        }
        let q_tokens: Vec<&str> = q.split(' ').filter(|t| !t.is_empty()).collect();

        let mut scored: Vec<(u32, &SearchEntry)> = Vec::new();
        for entry in &self.entries {
            let score = score_entry(entry, &q, &q_tokens);
            if score > 0 {
                scored.push((score, entry));
            }
        }

        scored.sort_by(|(sa, ea), (sb, eb)| {
            sb.cmp(sa)
                .then_with(|| eb.priority.cmp(&ea.priority))
                .then_with(|| ea.lower_name.cmp(&eb.lower_name))
                .then_with(|| ea.place.name.cmp(&eb.place.name))
                .then_with(|| ea.place.id.cmp(&eb.place.id))
        });

        // Deduplicate exact normalized display names in final output (highest-ranked wins).
        let mut results = Vec::with_capacity(clamped_limit.min(scored.len()));
        let mut seen_names: HashSet<&str> = HashSet::new();
        for (_, entry) in scored {
            if !seen_names.insert(entry.norm_name.as_str()) {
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

fn build_search_entry(place: Place, is_curated: bool, priority: u32) -> SearchEntry {
    let norm_name = normalize(&place.name);
    let norm_district = normalize(&place.district);
    let norm_aliases: Vec<String> = place
        .aliases
        .iter()
        .map(|a| normalize(a))
        .filter(|a| !a.is_empty())
        .collect();
    let mut haystack_tokens: Vec<String> = norm_name
        .split(' ')
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect();
    for alias in &norm_aliases {
        haystack_tokens.extend(
            alias
                .split(' ')
                .filter(|t| !t.is_empty())
                .map(str::to_string),
        );
    }

    let lower_name = place.name.to_lowercase();
    SearchEntry {
        place,
        is_curated,
        priority,
        lower_name,
        norm_name,
        norm_district,
        norm_aliases,
        haystack_tokens,
    }
}

fn normalize(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut last_was_space = true;

    for ch in value.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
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

/// Bounded Levenshtein edit distance for mild Jakarta typo tolerance (early-exit).
fn edit_distance(a: &str, b: &str, max_edits: usize) -> usize {
    if a == b {
        return 0;
    }
    let a_bytes = a.as_bytes();
    let b_bytes = b.as_bytes();
    if a_bytes.len().abs_diff(b_bytes.len()) > max_edits {
        return max_edits + 1;
    }

    let mut dp: Vec<usize> = (0..=b_bytes.len()).collect();
    for (i, &ac) in a_bytes.iter().enumerate() {
        let mut prev = dp[0];
        dp[0] = i + 1;
        let mut row_min = dp[0];
        for (j, &bc) in b_bytes.iter().enumerate() {
            let temp = dp[j + 1];
            let cost = usize::from(ac != bc);
            let val = (dp[j + 1] + 1).min(dp[j] + 1).min(prev + cost);
            dp[j + 1] = val;
            if val < row_min {
                row_min = val;
            }
            prev = temp;
        }
        if row_min > max_edits {
            return max_edits + 1;
        }
    }
    dp[b_bytes.len()]
}

fn score_entry(entry: &SearchEntry, q: &str, q_tokens: &[&str]) -> u32 {
    let base = if entry.norm_aliases.iter().any(|a| a == q) {
        100
    } else if entry.norm_name == q {
        99
    } else if entry.norm_name.starts_with(q) {
        90
    } else if entry.norm_aliases.iter().any(|a| a.starts_with(q)) {
        85
    } else if entry.norm_name.contains(q) {
        75
    } else if entry.norm_aliases.iter().any(|a| a.contains(q)) {
        70
    } else if entry.norm_district.contains(q) {
        38
    } else {
        let mut matched = 0usize;
        let mut token_bonus = 0u32;

        for qt in q_tokens {
            if entry.haystack_tokens.iter().any(|ht| ht.starts_with(qt)) {
                matched += 1;
                token_bonus += 18;
                continue;
            }
            let q_len = qt.len();
            if q_len >= 4 {
                let max_edits = if q_len >= 6 { 2 } else { 1 };
                if entry.haystack_tokens.iter().any(|ht| {
                    ht.len() >= 3
                        && q_len.abs_diff(ht.len()) <= max_edits
                        && edit_distance(qt, ht, max_edits) <= max_edits
                }) {
                    matched += 1;
                    token_bonus += 10;
                }
            }
        }

        if matched == q_tokens.len() && matched > 0 {
            35 + token_bonus
        } else if matched > 0 {
            token_bonus
        } else {
            0
        }
    };

    if base == 0 {
        0
    } else if entry.is_curated {
        base + 15
    } else {
        base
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
            },
            Place {
                id: "place-pim".to_string(),
                name: "Pondok Indah Mall (PIM)".to_string(),
                aliases: vec!["pim".to_string(), "pondok indah".to_string()],
                category: PlaceCategory::Mall,
                district: "South Jakarta".to_string(),
                coord: [106.7839, -6.2655],
            },
            Place {
                id: "place-kokas".to_string(),
                name: "Kota Kasablanka".to_string(),
                aliases: vec!["kokas".to_string(), "casablanca".to_string()],
                category: PlaceCategory::Mall,
                district: "South Jakarta".to_string(),
                coord: [106.8424, -6.2244],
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

    #[test]
    fn alias_exact_and_case_insensitive_matching() {
        let geo = sample_geocoder();
        assert_eq!(geo.search("GI", 5)[0].id, "place-gi");
        assert_eq!(geo.search("pim", 5)[0].id, "place-pim");
        assert_eq!(geo.search("Kokas", 5)[0].id, "place-kokas");
    }

    #[test]
    fn typo_tolerant_and_empty_queries_work() {
        let geo = sample_geocoder();
        let typo_hits = geo.search("kasablnka", 5);
        assert!(!typo_hits.is_empty());
        assert_eq!(typo_hits[0].id, "place-kokas");

        let featured = geo.search("   ", 1);
        assert_eq!(featured.len(), 1);
        assert_eq!(featured[0].id, "place-gi");

        let punct = geo.search("!!!", 2);
        assert_eq!(punct.len(), 2);
        assert_eq!(punct[0].id, "place-gi");
    }

    #[test]
    fn full_index_searches_landmarks_and_all_6807_stops() {
        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let places = PlacesData::load_from_dir(&data_dir).expect("load places");
        let network = TransitNetwork::load_from_dir(&data_dir).expect("load network");
        let geo = CuratedPlaceGeocoder::from_places_and_network(&places, &network);

        // Curated landmarks remain #1 ahead of stops
        assert_eq!(geo.search("GI", 5)[0].id, "place-gi");
        assert_eq!(geo.search("PIM", 5)[0].id, "place-pim");
        assert_eq!(geo.search("Kokas", 5)[0].id, "place-kokas");
        assert_eq!(geo.search("manggari", 5)[0].id, "place-manggarai");

        // Real stops/halte/stations resolve cleanly with zero duplicate normalized names
        for (query, expected_name) in [
            ("Tanjung Priok", "Tanjung Priok"),
            ("Tosari", "Tosari"),
            ("CSW", "CSW 1"),
            ("Harmoni", "Harmoni Central"),
            ("Stasiun Tebet", "Stasiun Tebet"),
            ("Kalideres", "Kalideres"),
            ("Kampung Rambutan", "Kampung Rambutan"),
            ("Lebak Bulus", "Lebak Bulus / Poins Square"),
        ] {
            let hits = geo.search(query, 8);
            assert!(!hits.is_empty(), "empty hits for '{query}'");
            assert_eq!(
                hits[0].name,
                expected_name,
                "unexpected #1 for '{query}': {:?}",
                hits.iter().map(|h| &h.name).collect::<Vec<_>>()
            );
            let mut seen = HashSet::new();
            for h in &hits {
                let nn = normalize(&h.name);
                assert!(
                    seen.insert(nn.clone()),
                    "duplicate display name '{nn}' in hits for '{query}'"
                );
            }
        }

        let tj1 = geo.search("TJ 1", 8);
        assert!(!tj1.is_empty());
        assert!(tj1
            .iter()
            .any(|p| p.aliases.iter().any(|a| a == "TJ 1" || a == "TJ")));
    }
}
