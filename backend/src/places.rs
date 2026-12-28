use crate::data::PlacesData;
use crate::models::Place;

/// Pluggable geocoding interface so future Photon/OSM or commercial Jakarta
/// place search providers can slot in without changing HTTP route handlers
/// (see `[UNSOLVED]` Jakarta place search in PRD.md).
pub trait PlaceGeocoder: Send + Sync {
    fn source_id(&self) -> &'static str;
    fn is_unsolved_starter(&self) -> bool;
    fn search(&self, query: &str, limit: usize) -> Vec<Place>;
}

/// Curated offline/starter Jakarta landmark & station geocoder matching `src/data/places.ts`.
#[derive(Debug, Clone)]
pub struct CuratedPlaceGeocoder {
    places: Vec<Place>,
    featured_places: Vec<Place>,
}

impl CuratedPlaceGeocoder {
    pub fn from_places_data(data: &PlacesData) -> Self {
        Self {
            places: data.places().to_vec(),
            featured_places: data.featured_places().into_iter().cloned().collect(),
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
        let trimmed = query.trim();
        let clamped_limit = limit.max(1);
        if trimmed.is_empty() {
            return self
                .featured_places
                .iter()
                .take(clamped_limit)
                .cloned()
                .collect();
        }

        let mut scored: Vec<(u32, &Place)> = self
            .places
            .iter()
            .filter_map(|place| {
                let s = score_place(place, trimmed);
                if s > 0 {
                    Some((s, place))
                } else {
                    None
                }
            })
            .collect();

        scored.sort_by(|(sa, pa), (sb, pb)| {
            sb.cmp(sa)
                .then_with(|| {
                    pa.name
                        .to_ascii_lowercase()
                        .cmp(&pb.name.to_ascii_lowercase())
                })
                .then_with(|| pa.name.cmp(&pb.name))
        });

        scored
            .into_iter()
            .take(clamped_limit)
            .map(|(_, place)| place.clone())
            .collect()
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

/// Bounded Levenshtein edit distance for mild Jakarta typo tolerance.
fn edit_distance(a: &str, b: &str) -> usize {
    if a == b {
        return 0;
    }
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    if a_chars.len().abs_diff(b_chars.len()) > 2 {
        return 3;
    }

    let mut dp: Vec<usize> = (0..=b_chars.len()).collect();
    for (i, &ac) in a_chars.iter().enumerate() {
        let mut prev = dp[0];
        dp[0] = i + 1;
        for (j, &bc) in b_chars.iter().enumerate() {
            let temp = dp[j + 1];
            let cost = usize::from(ac != bc);
            dp[j + 1] = (dp[j + 1] + 1).min(dp[j] + 1).min(prev + cost);
            prev = temp;
        }
    }
    dp[b_chars.len()]
}

fn score_place(place: &Place, raw_query: &str) -> u32 {
    let q = normalize(raw_query);
    if q.is_empty() {
        return 0;
    }

    let name = normalize(&place.name);
    let district = normalize(&place.district);
    let aliases: Vec<String> = place.aliases.iter().map(|a| normalize(a)).collect();

    if aliases.iter().any(|a| a == &q) {
        return 100;
    }
    if name == q {
        return 99;
    }
    if name.starts_with(&q) {
        return 90;
    }
    if aliases.iter().any(|a| a.starts_with(&q)) {
        return 85;
    }
    if name.contains(&q) {
        return 75;
    }
    if aliases.iter().any(|a| a.contains(&q)) {
        return 70;
    }
    if district.contains(&q) {
        return 38;
    }

    let q_tokens: Vec<&str> = q.split(' ').filter(|t| !t.is_empty()).collect();
    let mut haystack_tokens: Vec<&str> = name.split(' ').filter(|t| !t.is_empty()).collect();
    for alias in &aliases {
        haystack_tokens.extend(alias.split(' ').filter(|t| !t.is_empty()));
    }

    let mut matched = 0usize;
    let mut token_bonus = 0u32;

    for qt in &q_tokens {
        if haystack_tokens.iter().any(|ht| ht.starts_with(qt)) {
            matched += 1;
            token_bonus += 18;
            continue;
        }
        let q_len = qt.chars().count();
        if q_len >= 4 {
            let max_edits = if q_len >= 6 { 2 } else { 1 };
            if haystack_tokens
                .iter()
                .any(|ht| ht.chars().count() >= 3 && edit_distance(qt, ht) <= max_edits)
            {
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{PlaceCategory, PlacesPayload};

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
        // Minor typo: "kasablnka" -> Kota Kasablanka
        let typo_hits = geo.search("kasablnka", 5);
        assert!(!typo_hits.is_empty());
        assert_eq!(typo_hits[0].id, "place-kokas");

        // Empty query returns featured places in order
        let featured = geo.search("   ", 1);
        assert_eq!(featured.len(), 1);
        assert_eq!(featured[0].id, "place-gi");
    }

    #[test]
    fn tied_scores_sort_case_insensitively_like_locale_compare() {
        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let places = PlacesData::load_from_dir(&data_dir).expect("load canonical places");
        let geo = CuratedPlaceGeocoder::from_places_data(&places);
        let ids: Vec<&str> = geo
            .search("GI", 8)
            .into_iter()
            .map(|p| match p.id.as_str() {
                "place-gi" => "place-gi",
                "place-benhil" => "place-benhil",
                "place-binus" => "place-binus",
                "place-kuningan" => "place-kuningan",
                _ => "other",
            })
            .collect();
        assert_eq!(
            ids,
            vec!["place-gi", "place-benhil", "place-binus", "place-kuningan"]
        );
    }
}
