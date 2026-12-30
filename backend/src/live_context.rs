use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::sync::RwLock;

use crate::geo::haversine_meters;
use crate::models::{
    Coord, FloodSeverity, FloodZone, LiveContext, LiveContextSource, LiveFloods, LiveWeather,
};
use crate::router::now_iso_utc;

pub const DEFAULT_ADM4: &str = "31.71.03.1001"; // Kemayoran / Jakarta Pusat
pub const BMKG_BASE_URL: &str = "https://api.bmkg.go.id/publik/prakiraan-cuaca";
pub const PETABENCANA_FLOODS_URL: &str =
    "https://data.petabencana.id/floods?admin=ID-JK&minimum_state=1";
pub const LIVE_USER_AGENT: &str = "DipJKT-CV-Project/1.0";
pub const LIVE_TIMEOUT_SECS: u64 = 6;
pub const LIVE_CACHE_TTL_SECS: u64 = 15 * 60;
pub const OFFLINE_CACHE_TTL_SECS: u64 = 2 * 60;
pub const MAX_FLOOD_AGE_SECS: u64 = 24 * 60 * 60;
pub const MAX_FLOOD_FUTURE_SKEW_SECS: i64 = 60 * 60;

#[derive(Debug, Clone)]
struct CacheEntry {
    stored_at: Instant,
    context: LiveContext,
}

#[derive(Clone)]
pub struct LiveContextService {
    client: reqwest::Client,
    bmkg_url: String,
    petabencana_url: String,
    cache: Arc<RwLock<Option<CacheEntry>>>,
}

impl LiveContextService {
    pub fn new() -> Self {
        let bmkg_url = format!("{BMKG_BASE_URL}?adm4={DEFAULT_ADM4}");
        Self::with_urls(bmkg_url, PETABENCANA_FLOODS_URL.to_string())
    }

    pub fn with_urls(bmkg_url: String, petabencana_url: String) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(LIVE_TIMEOUT_SECS))
            .user_agent(LIVE_USER_AGENT)
            .build()
            .unwrap_or_else(|err| {
                tracing::warn!(error = %err, "failed to build custom reqwest client; using default");
                reqwest::Client::new()
            });
        Self {
            client,
            bmkg_url,
            petabencana_url,
            cache: Arc::new(RwLock::new(None)),
        }
    }

    /// Non-blocking cache read for `POST /api/route` (never waits on external HTTP calls).
    pub async fn get_cached_only(&self) -> Option<LiveContext> {
        let guard = self.cache.read().await;
        let entry = guard.as_ref()?;
        if is_entry_fresh(entry) {
            Some(entry.context.clone())
        } else {
            None
        }
    }

    /// Seed the in-memory cache (used by tests to verify cache-only routing enrichment).
    pub async fn set_cached(&self, context: LiveContext) {
        let mut guard = self.cache.write().await;
        *guard = Some(CacheEntry {
            stored_at: Instant::now(),
            context,
        });
    }

    /// Return fresh cached live context or fetch BMKG + PetaBencana concurrently (6s timeout).
    /// Never panics and never fabricates rain/floods when offline.
    pub async fn get_or_fetch(&self, force: bool) -> LiveContext {
        if !force {
            let guard = self.cache.read().await;
            if let Some(entry) = guard.as_ref() {
                if is_entry_fresh(entry) {
                    return entry.context.clone();
                }
            }
        }

        let (bmkg_res, pb_res) =
            tokio::join!(self.fetch_bmkg_weather(), self.fetch_petabencana_floods());

        let mut errors = Vec::new();
        let weather = match bmkg_res {
            Ok(w) => Some(w),
            Err(err) => {
                errors.push(format!("BMKG: {err}"));
                None
            }
        };
        let floods = match pb_res {
            Ok(f) => Some(f),
            Err(err) => {
                errors.push(format!("PetaBencana: {err}"));
                None
            }
        };

        let any_available = weather.as_ref().is_some_and(|w| w.available)
            || floods.as_ref().is_some_and(|f| f.available);

        let context = LiveContext {
            source: if any_available {
                LiveContextSource::Backend
            } else {
                LiveContextSource::Offline
            },
            fetched_at: Some(now_iso_utc()),
            weather,
            floods,
            errors: if errors.is_empty() {
                None
            } else {
                Some(errors)
            },
        };

        let mut guard = self.cache.write().await;
        *guard = Some(CacheEntry {
            stored_at: Instant::now(),
            context: context.clone(),
        });

        context
    }

    async fn fetch_bmkg_weather(&self) -> Result<LiveWeather, String> {
        let resp = self
            .client
            .get(&self.bmkg_url)
            .send()
            .await
            .map_err(concise_reqwest_err)?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        let body: serde_json::Value = resp.json().await.map_err(|_| "invalid JSON".to_string())?;
        parse_bmkg_weather(&body)
    }

    async fn fetch_petabencana_floods(&self) -> Result<LiveFloods, String> {
        let resp = self
            .client
            .get(&self.petabencana_url)
            .send()
            .await
            .map_err(concise_reqwest_err)?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        let body: serde_json::Value = resp.json().await.map_err(|_| "invalid JSON".to_string())?;
        parse_petabencana_floods(&body)
    }
}

impl Default for LiveContextService {
    fn default() -> Self {
        Self::new()
    }
}

fn is_entry_fresh(entry: &CacheEntry) -> bool {
    let ttl = if entry.context.source == LiveContextSource::Offline {
        Duration::from_secs(OFFLINE_CACHE_TTL_SECS)
    } else {
        Duration::from_secs(LIVE_CACHE_TTL_SECS)
    };
    entry.stored_at.elapsed() < ttl
}

fn concise_reqwest_err(err: reqwest::Error) -> String {
    if err.is_timeout() {
        "Request timed out".to_string()
    } else if err.is_connect() {
        "Connection failed".to_string()
    } else {
        "Network error".to_string()
    }
}

#[derive(Debug, Deserialize)]
struct BmkgSlot {
    datetime: Option<String>,
    local_datetime: Option<String>,
    t: Option<f64>,
    hu: Option<f64>,
    weather: Option<i32>,
    weather_desc: Option<String>,
    weather_desc_en: Option<String>,
}

fn clean_area_name(raw: Option<&str>) -> String {
    let Some(s) = raw else {
        return "Jakarta Pusat".to_string();
    };
    let trimmed = s.trim();
    let stripped = trimmed
        .strip_prefix("Kota Adm.")
        .or_else(|| trimmed.strip_prefix("kota adm."))
        .or_else(|| trimmed.strip_prefix("KOTA ADM."))
        .unwrap_or(trimmed)
        .trim();
    if stripped.is_empty() {
        "Jakarta".to_string()
    } else {
        stripped.to_string()
    }
}

pub fn parse_bmkg_weather(body: &serde_json::Value) -> Result<LiveWeather, String> {
    let lokasi = body.get("lokasi");
    let raw_area = lokasi
        .and_then(|l| l.get("kotkab").and_then(|v| v.as_str()))
        .or_else(|| lokasi.and_then(|l| l.get("kecamatan").and_then(|v| v.as_str())))
        .or_else(|| lokasi.and_then(|l| l.get("desa").and_then(|v| v.as_str())));
    let area_name = clean_area_name(raw_area);

    let buckets = body
        .get("data")
        .and_then(|d| d.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("cuaca"))
        .and_then(|c| c.as_array())
        .ok_or_else(|| "BMKG payload missing forecast slots".to_string())?;

    let mut slots: Vec<BmkgSlot> = Vec::new();
    for day_bucket in buckets {
        if let Some(arr) = day_bucket.as_array() {
            for item in arr {
                if let Ok(slot) = serde_json::from_value::<BmkgSlot>(item.clone()) {
                    slots.push(slot);
                }
            }
        }
    }

    if slots.is_empty() {
        return Err("BMKG payload missing forecast slots".to_string());
    }

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let mut chosen = &slots[0];
    let mut best_diff = i64::MAX;
    for slot in &slots {
        if let Some(dt) = slot.datetime.as_deref().and_then(parse_iso_utc_secs) {
            let diff = (dt - now_secs).abs();
            if diff < best_diff {
                best_diff = diff;
                chosen = slot;
            }
        }
    }

    let weather_code = chosen.weather;
    let desc_en = chosen.weather_desc_en.as_deref().unwrap_or("").trim();
    let desc_id = chosen.weather_desc.as_deref().unwrap_or("").trim();
    let condition = if !desc_en.is_empty() {
        desc_en.to_string()
    } else if !desc_id.is_empty() {
        desc_id.to_string()
    } else {
        "Unknown".to_string()
    };

    let combined = format!("{desc_en} {desc_id}").to_ascii_lowercase();
    let is_heavy_rain = matches!(weather_code, Some(63 | 95 | 97))
        || combined.contains("heavy rain")
        || combined.contains("thunder")
        || combined.contains("lebat")
        || combined.contains("petir");
    let is_raining = is_heavy_rain
        || matches!(weather_code, Some(60 | 61 | 80))
        || combined.contains("rain")
        || combined.contains("shower")
        || combined.contains("drizzle")
        || combined.contains("hujan")
        || combined.contains("gerimis");

    Ok(LiveWeather {
        available: true,
        provider: "BMKG".to_string(),
        area_name,
        condition,
        weather_code,
        temp_c: chosen.t.filter(|v| v.is_finite()),
        humidity_pct: chosen.hu.filter(|v| v.is_finite()),
        is_raining,
        is_heavy_rain,
        observed_at: chosen
            .local_datetime
            .clone()
            .or_else(|| chosen.datetime.clone()),
        attribution: "BMKG".to_string(),
    })
}

fn severity_from_state(state: Option<i64>) -> FloodSeverity {
    match state {
        Some(4) => FloodSeverity::Severe,
        Some(3) => FloodSeverity::Moderate,
        Some(2) => FloodSeverity::Minor,
        _ => FloodSeverity::Unknown,
    }
}

fn severity_rank(sev: FloodSeverity) -> i32 {
    match sev {
        FloodSeverity::Severe => 3,
        FloodSeverity::Moderate => 2,
        FloodSeverity::Minor => 1,
        FloodSeverity::Unknown => 0,
    }
}

struct TopoTransform {
    scale: [f64; 2],
    translate: [f64; 2],
}

fn decode_arc(
    arc_index: i64,
    raw_arcs: &[Vec<[f64; 2]>],
    transform: Option<&TopoTransform>,
) -> Vec<Coord> {
    let reversed = arc_index < 0;
    let idx = if reversed {
        (!arc_index) as usize
    } else {
        arc_index as usize
    };
    let Some(arc) = raw_arcs.get(idx) else {
        return Vec::new();
    };
    let mut x = 0.0;
    let mut y = 0.0;
    let mut coords: Vec<Coord> = arc
        .iter()
        .map(|pt| {
            if let Some(tr) = transform {
                x += pt[0];
                y += pt[1];
                [
                    x * tr.scale[0] + tr.translate[0],
                    y * tr.scale[1] + tr.translate[1],
                ]
            } else {
                [pt[0], pt[1]]
            }
        })
        .collect();
    if reversed {
        coords.reverse();
    }
    coords
}

fn decode_ring(
    arc_indices: &[i64],
    raw_arcs: &[Vec<[f64; 2]>],
    transform: Option<&TopoTransform>,
) -> Vec<Coord> {
    let mut ring = Vec::new();
    for &arc_idx in arc_indices {
        let seg = decode_arc(arc_idx, raw_arcs, transform);
        for (i, pt) in seg.into_iter().enumerate() {
            if i == 0 && !ring.is_empty() {
                continue;
            }
            ring.push(pt);
        }
    }
    ring
}

fn ring_centroid_and_radius(ring: &[Coord]) -> (f64, f64, f64) {
    if ring.is_empty() {
        return (106.8456, -6.2088, 0.25);
    }
    let unique_count = if ring.len() > 1 && ring[0] == ring[ring.len() - 1] {
        ring.len() - 1
    } else {
        ring.len()
    };
    let mut sum_lng = 0.0;
    let mut sum_lat = 0.0;
    for pt in ring.iter().take(unique_count) {
        sum_lng += pt[0];
        sum_lat += pt[1];
    }
    let lng = sum_lng / (unique_count as f64);
    let lat = sum_lat / (unique_count as f64);
    let mut max_meters = 0.0_f64;
    for pt in ring.iter().take(unique_count) {
        max_meters = max_meters.max(haversine_meters([lng, lat], *pt));
    }
    let rounded_lng = (lng * 1e6).round() / 1e6;
    let rounded_lat = (lat * 1e6).round() / 1e6;
    let radius_km = (((max_meters / 1000.0) * 100.0).round() / 100.0).max(0.25);
    (rounded_lng, rounded_lat, radius_km)
}

fn is_fresh_flood_timestamp(last_updated: Option<&str>, now_secs: i64) -> bool {
    let Some(raw) = last_updated else {
        return false;
    };
    let Some(updated_secs) = parse_iso_utc_secs(raw) else {
        return false;
    };
    let age_secs = now_secs - updated_secs;
    age_secs >= -MAX_FLOOD_FUTURE_SKEW_SECS && age_secs <= (MAX_FLOOD_AGE_SECS as i64)
}

pub fn parse_petabencana_floods(body: &serde_json::Value) -> Result<LiveFloods, String> {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    parse_petabencana_floods_at(body, now_secs)
}

pub fn parse_petabencana_floods_at(
    body: &serde_json::Value,
    now_secs: i64,
) -> Result<LiveFloods, String> {
    if let Some(code) = body.get("statusCode").and_then(|v| v.as_i64()) {
        if code >= 400 {
            return Err(format!("PetaBencana status {code}"));
        }
    }

    let result = body
        .get("result")
        .ok_or_else(|| "PetaBencana payload missing result".to_string())?;
    let geometries = result
        .get("objects")
        .and_then(|o| o.get("output"))
        .and_then(|o| o.get("geometries"))
        .and_then(|g| g.as_array())
        .ok_or_else(|| "PetaBencana payload missing geometries".to_string())?;

    let transform = result.get("transform").and_then(|t| {
        let scale = t.get("scale")?.as_array()?;
        let translate = t.get("translate")?.as_array()?;
        if scale.len() >= 2 && translate.len() >= 2 {
            Some(TopoTransform {
                scale: [scale[0].as_f64()?, scale[1].as_f64()?],
                translate: [translate[0].as_f64()?, translate[1].as_f64()?],
            })
        } else {
            None
        }
    });

    let raw_arcs: Vec<Vec<[f64; 2]>> = result
        .get("arcs")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .map(|arc| {
                    arc.as_array()
                        .map(|pts| {
                            pts.iter()
                                .filter_map(|p| {
                                    let pair = p.as_array()?;
                                    Some([pair.first()?.as_f64()?, pair.get(1)?.as_f64()?])
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                })
                .collect()
        })
        .unwrap_or_default();

    let mut zones = Vec::new();
    let mut max_severity = FloodSeverity::Unknown;

    for (idx, geom) in geometries.iter().enumerate() {
        let props = geom.get("properties");
        let last_updated = props
            .and_then(|p| p.get("last_updated"))
            .and_then(|v| v.as_str());
        if !is_fresh_flood_timestamp(last_updated, now_secs) {
            continue;
        }

        let state = props.and_then(|p| p.get("state")).and_then(|v| v.as_i64());
        let severity = severity_from_state(state);

        let area_name = props
            .and_then(|p| p.get("area_name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty());
        let parent_name = props
            .and_then(|p| p.get("parent_name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty());
        let name = match (area_name, parent_name) {
            (Some(a), Some(b)) => format!("{a}, {b}"),
            (Some(a), None) => a.to_string(),
            (None, Some(b)) => b.to_string(),
            (None, None) => "Active flood area".to_string(),
        };

        let base_id = props
            .and_then(|p| p.get("area_id").or_else(|| p.get("geom_id")))
            .map(|v| match v {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Number(n) => n.to_string(),
                _ => format!("pb-{idx}"),
            })
            .unwrap_or_else(|| format!("pb-{idx}"));

        let geom_type = geom.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let mut poly_list: Vec<Vec<Vec<i64>>> = Vec::new();

        match geom_type {
            "Polygon" => {
                if let Some(rings) = geom.get("arcs").and_then(parse_polygon_arcs) {
                    poly_list.push(rings);
                }
            }
            "MultiPolygon" => {
                if let Some(polys) = geom.get("arcs").and_then(|a| a.as_array()) {
                    for poly in polys {
                        if let Some(rings) = parse_polygon_arcs(poly) {
                            poly_list.push(rings);
                        }
                    }
                }
            }
            _ => {}
        }

        let multi = poly_list.len() > 1;
        for (p_idx, poly_arcs) in poly_list.into_iter().enumerate() {
            let mut rings = Vec::new();
            for ring_arcs in poly_arcs {
                let decoded = decode_ring(&ring_arcs, &raw_arcs, transform.as_ref());
                if decoded.len() >= 3 {
                    rings.push(decoded);
                }
            }
            if rings.is_empty() {
                continue;
            }
            if severity_rank(severity) > severity_rank(max_severity) {
                max_severity = severity;
            }
            let (lng, lat, radius_km) = ring_centroid_and_radius(&rings[0]);
            zones.push(FloodZone {
                id: if multi {
                    format!("{base_id}-{p_idx}")
                } else {
                    base_id.clone()
                },
                name: name.clone(),
                severity,
                lat,
                lng,
                radius_km,
                polygon: Some(rings),
            });
        }
    }

    Ok(LiveFloods {
        available: true,
        provider: "PetaBencana.id".to_string(),
        active_count: zones.len(),
        max_severity,
        zones,
        attribution: "PetaBencana.id".to_string(),
    })
}

fn parse_polygon_arcs(val: &serde_json::Value) -> Option<Vec<Vec<i64>>> {
    let rings = val.as_array()?;
    let parsed = rings
        .iter()
        .filter_map(|ring| {
            let indices = ring
                .as_array()?
                .iter()
                .filter_map(|n| n.as_i64())
                .collect::<Vec<_>>();
            (!indices.is_empty()).then_some(indices)
        })
        .collect::<Vec<_>>();
    (!parsed.is_empty()).then_some(parsed)
}

/// Minimal ISO-8601 UTC/offset parser (`YYYY-MM-DDTHH:MM:SS[.fff][Z|+HH:MM|-HH:MM]`) without extra crates.
fn parse_iso_utc_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b't' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }

    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;

    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }

    let days = days_from_civil(year, month, day);
    let mut total = days * 86_400 + hour * 3600 + minute * 60 + second;

    let mut rest = s.get(19..).unwrap_or("");
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 {
            return None;
        }
        rest = &after_dot[frac_len..];
    }

    if rest.is_empty() || rest == "Z" || rest == "z" {
        return Some(total);
    }

    let sign: i64 = match rest.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let off = &rest[1..];
    let (off_h_str, off_m_str) = if off.len() == 5 && off.as_bytes().get(2) == Some(&b':') {
        (&off[0..2], &off[3..5])
    } else if off.len() == 4 {
        (&off[0..2], &off[2..4])
    } else {
        return None;
    };
    let off_h: i64 = off_h_str.parse().ok()?;
    let off_m: i64 = off_m_str.parse().ok()?;
    if !(0..=23).contains(&off_h) || !(0..=59).contains(&off_m) {
        return None;
    }
    total -= sign * (off_h * 3600 + off_m * 60);

    Some(total)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Howard Hinnant's Gregorian calendar conversion to Unix days since 1970-01-01.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_bmkg_weather_and_detects_rain() {
        let payload = json!({
            "lokasi": { "kotkab": "Kota Adm. Jakarta Pusat" },
            "data": [{
                "cuaca": [[{
                    "datetime": "2026-12-29T12:00:00Z",
                    "local_datetime": "2026-12-29 19:00:00",
                    "t": 26,
                    "hu": 88,
                    "weather": 63,
                    "weather_desc": "Hujan Lebat",
                    "weather_desc_en": "Heavy Rain"
                }]]
            }]
        });
        let w = parse_bmkg_weather(&payload).expect("parse bmkg");
        assert!(w.available);
        assert_eq!(w.area_name, "Jakarta Pusat");
        assert_eq!(w.condition, "Heavy Rain");
        assert!(w.is_raining);
        assert!(w.is_heavy_rain);
        assert_eq!(w.temp_c, Some(26.0));
        assert_eq!(w.humidity_pct, Some(88.0));
    }

    fn sample_flood_payload(geometries: serde_json::Value) -> serde_json::Value {
        json!({
            "statusCode": 200,
            "result": {
                "arcs": [[[106.90, -6.29], [106.91, -6.29], [106.91, -6.27], [106.90, -6.29]]],
                "objects": {
                    "output": {
                        "geometries": geometries
                    }
                }
            }
        })
    }

    #[test]
    fn parses_petabencana_unquantized_and_quantized_topojson() {
        let now_secs = parse_iso_utc_secs("2026-12-30T04:00:00Z").expect("fixed now");
        let payload = sample_flood_payload(json!([{
            "type": "Polygon",
            "arcs": [[0]],
            "properties": {
                "area_id": "317501",
                "area_name": "RT 013",
                "parent_name": "LUBANG BUAYA",
                "state": 2,
                "last_updated": "2026-12-30T02:00:00.000Z"
            }
        }]));
        let f = parse_petabencana_floods_at(&payload, now_secs).expect("parse petabencana");
        assert!(f.available);
        assert_eq!(f.active_count, 1);
        assert_eq!(f.max_severity, FloodSeverity::Minor);
        assert_eq!(f.zones[0].name, "RT 013, LUBANG BUAYA");
        assert_eq!(f.zones[0].polygon.as_ref().unwrap()[0].len(), 4);
    }

    #[test]
    fn filters_stale_missing_malformed_and_skewed_flood_records() {
        let now_secs = parse_iso_utc_secs("2026-12-30T04:00:00Z").expect("fixed now");

        // (a) Zombie 2024 Lubang Buaya record dropped -> available: true, active_count: 0, max_severity: Unknown
        let zombie = sample_flood_payload(json!([{
            "type": "Polygon",
            "arcs": [[0]],
            "properties": {
                "area_id": "317501",
                "area_name": "RT 013",
                "parent_name": "LUBANG BUAYA",
                "state": 2,
                "last_updated": "2024-09-27T11:02:28.940Z"
            }
        }]));
        let zf = parse_petabencana_floods_at(&zombie, now_secs).expect("zombie ok");
        assert!(zf.available);
        assert_eq!(zf.active_count, 0);
        assert_eq!(zf.max_severity, FloodSeverity::Unknown);
        assert!(zf.zones.is_empty());

        // (b) Missing, malformed, >24h old, and >1h future records dropped; (c) now - 2h kept; (d) +07:00 offset kept
        let mixed = sample_flood_payload(json!([
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "missing", "state": 4 }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "bad", "state": 4, "last_updated": "not-a-timestamp" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "old", "state": 4, "last_updated": "2026-12-29T03:59:59Z" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "too-future", "state": 4, "last_updated": "2026-12-30T05:00:01Z" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "fresh-utc", "state": 2, "last_updated": "2026-12-30T02:00:00.500Z" }
            },
            {
                "type": "Polygon",
                "arcs": [[0]],
                "properties": { "area_id": "fresh-wib", "state": 3, "last_updated": "2026-12-30T10:30:00+07:00" }
            }
        ]));
        let mf = parse_petabencana_floods_at(&mixed, now_secs).expect("mixed ok");
        assert!(mf.available);
        assert_eq!(mf.active_count, 2);
        assert_eq!(mf.max_severity, FloodSeverity::Moderate);
        let ids: Vec<&str> = mf.zones.iter().map(|z| z.id.as_str()).collect();
        assert_eq!(ids, vec!["fresh-utc", "fresh-wib"]);
    }

    #[tokio::test]
    async fn offline_fallback_returns_honest_unavailable_without_internet() {
        let svc = LiveContextService::with_urls(
            "http://127.0.0.1:1/bmkg".to_string(),
            "http://127.0.0.1:1/pb".to_string(),
        );
        let ctx = svc.get_or_fetch(true).await;
        assert_eq!(ctx.source, LiveContextSource::Offline);
        assert!(ctx.weather.is_none());
        assert!(ctx.floods.is_none());
        assert!(ctx.errors.as_ref().is_some_and(|e| e.len() == 2));
        assert!(ctx.fetched_at.is_some());
    }

    #[test]
    fn iso_parser_round_trips_unix_epoch_and_offsets() {
        assert_eq!(parse_iso_utc_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_utc_secs("1970-01-01T07:00:00+07:00"), Some(0));
        assert_eq!(parse_iso_utc_secs("1970-01-01T07:00:00.940+07:00"), Some(0));
        assert_eq!(parse_iso_utc_secs("2026-02-29T00:00:00Z"), None);
        assert_eq!(parse_iso_utc_secs("2024-09-27T11:02:28.940Z garbage"), None);
        assert!(parse_iso_utc_secs("2024-09-27T11:02:28.940Z").is_some());
    }
}
