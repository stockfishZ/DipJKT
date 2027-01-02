use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fmt;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::data::{KecamatanData, TransitNetwork};
use crate::dipml::{
    build_dipml_context_with_kecamatan, resolve_leg_rain_tier, DipmlContext, DipmlTraffic,
    RainTier, CFD_ADDED_MINUTES_TJ,
};
use crate::geo::{
    build_ojol_deep_links, estimate_ojol_car, estimate_ojol_moto, estimate_walk_minutes,
    format_idr_short, haversine_meters, is_coord_in_jakarta_bounds, is_finite_coord, mode_color,
    round_meters_u32, round_to_500, slice_polyline_between_coords, OjolCarOptions, OjolMotoOptions,
    SliceOptions, WalkOptions,
};
use crate::models::{
    ConditionId, Coord, DipmlLegInfo, LocalizedText, Preferences, RouteLeg, RouteOption,
    RouteRequest, RouteResponse, RouteTag, RouteTier, RuleKey, RuleSeverity, RuleViolation,
    TransitLine, TransitMode, WeatherSource, ENGINE_ID,
};

const INTERCHANGE_TRANSFER_RADIUS_M: f64 = 520.0;
const MAX_WALK_ACCESS_M: f64 = 2200.0;
const OJOL_BRIDGE_THRESHOLD_M: f64 = 260.0;
const OJOL_HUB_RADIUS_M: f64 = 6800.0;
const MAX_RETURNED_ROUTES: usize = 8;
const PREF_PENALTY_SCALE_WITH_CONDITIONS: f64 = 0.15;

/// Jakarta timezone offset: WIB = UTC+7.
const WIB_OFFSET_SECS: u64 = 7 * 3600;

/// Sensible default saved preferences matching `src/engine/router.ts`.
pub const DEFAULT_PREFERENCES: Preferences = Preferences {
    max_walk_meters: 1000,
    allow_ojol_moto: true,
    allow_ojol_car: true,
    max_budget_idr: Some(50_000),
    max_transfers: Some(2),
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteValidationError {
    InvalidCoordinate(&'static str),
    OutOfJakarta(&'static str),
    InvalidDepartureHour,
}

impl fmt::Display for RouteValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidCoordinate(which) => {
                write!(f, "{which} coordinate must be finite [lng, lat] values")
            }
            Self::OutOfJakarta(which) => {
                write!(f, "{which} point is outside Core DKI Jakarta coverage (v1)")
            }
            Self::InvalidDepartureHour => {
                write!(f, "departureHour must be a finite number")
            }
        }
    }
}

impl std::error::Error for RouteValidationError {}

fn mode_speed_kmh(mode: TransitMode) -> f64 {
    match mode {
        TransitMode::Walk => 4.5,
        TransitMode::Mrt => 36.0,
        TransitMode::Lrt => 32.0,
        TransitMode::Krl => 32.0,
        TransitMode::Tj => 22.0,
        TransitMode::Mikrotrans => 16.0,
        TransitMode::OjolMoto => 23.0,
        TransitMode::OjolCar => 17.0,
    }
}

/// Current local Jakarta hour (0..=23, WIB = UTC+7), safe for UTC/Singapore cloud servers.
pub fn current_jakarta_hour() -> u8 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    (((secs + WIB_OFFSET_SECS) / 3600) % 24) as u8
}

/// Current local Jakarta hour including fractional minutes (0.0..24.0, WIB = UTC+7).
pub fn current_jakarta_hour_fractional() -> f64 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let secs_of_day = (secs + WIB_OFFSET_SECS) % 86_400;
    (secs_of_day as f64) / 3600.0
}

/// Current UTC Unix epoch timestamp in milliseconds.
pub fn now_unix_ms() -> i64 {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(dur.as_millis()).unwrap_or(i64::MAX)
}

/// Format a UTC Unix epoch millisecond timestamp as ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`).
pub fn iso_utc_from_unix_ms(unix_ms: i64) -> String {
    let total_secs = unix_ms.div_euclid(1000);
    let millis = unix_ms.rem_euclid(1000) as u32;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Current UTC timestamp formatted as ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`) without external crates.
pub fn now_iso_utc() -> String {
    iso_utc_from_unix_ms(now_unix_ms())
}

/// Parse an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)`) to epoch ms.
pub fn parse_iso_utc_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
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
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    let rest = s.get(19..)?;
    let (frac_ms, tz_part) = if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_end = after_dot
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(after_dot.len());
        if digits_end == 0 {
            return None;
        }
        let frac_str = &after_dot[..digits_end];
        let mut ms_val: i64 = 0;
        let mut place: i64 = 100;
        for ch in frac_str.chars().take(3) {
            ms_val += (ch as i64 - b'0' as i64) * place;
            place /= 10;
        }
        (ms_val, &after_dot[digits_end..])
    } else {
        (0, rest)
    };

    let tz_offset_secs: i64 = if tz_part == "Z" || tz_part == "z" {
        0
    } else if tz_part.len() == 6
        && (tz_part.starts_with('+') || tz_part.starts_with('-'))
        && tz_part.as_bytes()[3] == b':'
    {
        let sign: i64 = if tz_part.starts_with('+') { 1 } else { -1 };
        let oh: i64 = tz_part.get(1..3)?.parse().ok()?;
        let om: i64 = tz_part.get(4..6)?.parse().ok()?;
        if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day)?;
    let secs = days
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?
        .checked_sub(tz_offset_secs)?;
    secs.checked_mul(1000)?.checked_add(frac_ms)
}

/// Howard Hinnant's inverse Gregorian calendar conversion to Unix day count.
fn days_from_civil(y: i64, m: u32, d: u32) -> Option<i64> {
    let max_day = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if d < 1 || d > max_day {
        return None;
    }
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64; // [0, 399]
    let m_u64 = m as u64;
    let doy = (153 * (if m_u64 > 2 { m_u64 - 3 } else { m_u64 + 9 }) + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    Some(era * 146_097 + (doe as i64) - 719_468)
}

/// Howard Hinnant's Gregorian calendar conversion from Unix day count.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

/// Operating-hours check for a single transit line at integer/float WIB hour.
pub fn is_line_open_at_hour(line: &TransitLine, hour: f64) -> bool {
    let oh = &line.operating_hours;
    if oh.is_24h == Some(true) {
        return true;
    }
    if (oh.close - 24.0).abs() < f64::EPSILON {
        return hour >= oh.open && hour < 24.0;
    }
    if oh.open <= oh.close {
        return hour >= oh.open && hour < oh.close;
    }
    hour >= oh.open || hour < oh.close
}

fn effective_hour(departure_hour: Option<f64>) -> Result<f64, RouteValidationError> {
    match departure_hour {
        Some(raw) => {
            if !raw.is_finite() {
                return Err(RouteValidationError::InvalidDepartureHour);
            }
            Ok(raw.rem_euclid(24.0))
        }
        None => Ok(current_jakarta_hour_fractional()),
    }
}

fn is_after_hours_jakarta(hour: f64) -> bool {
    !(5.0..23.0).contains(&hour)
}

fn format_hour_wib(hour: f64) -> String {
    let total_mins = (hour * 60.0).round() as i64;
    let wrapped = total_mins.rem_euclid(1440);
    format!("{:02}:{:02}", wrapped / 60, wrapped % 60)
}

#[derive(Debug, Clone)]
enum GraphEdge {
    Ride {
        from_idx: usize,
        to_idx: usize,
        line_idx: usize,
        distance_meters: u32,
    },
    Transfer {
        from_idx: usize,
        to_idx: usize,
        distance_meters: u32,
    },
}

const GRID_CELL_DEG: f64 = 0.005;
const MAX_DIJKSTRA_POPS: usize = 25_000;

fn grid_cell_of(coord: Coord) -> (i32, i32) {
    (
        (coord[0] / GRID_CELL_DEG).floor() as i32,
        (coord[1] / GRID_CELL_DEG).floor() as i32,
    )
}

/// Precomputed static stop adjacency graph (built once at startup, shared immutably via Arc).
#[derive(Debug, Clone)]
pub struct RoutingGraph {
    adjacency: Vec<Vec<GraphEdge>>,
    grid: HashMap<(i32, i32), Vec<usize>>,
    stop_line_indices: Vec<Vec<usize>>,
    ojol_hub_indices: Vec<usize>,
}

impl RoutingGraph {
    pub fn build(network: &TransitNetwork) -> Self {
        let stops = network.stops();
        let lines = network.lines();
        let mut adjacency: Vec<Vec<GraphEdge>> = vec![Vec::new(); stops.len()];

        let stop_line_indices: Vec<Vec<usize>> = stops
            .iter()
            .map(|s| {
                s.line_ids
                    .iter()
                    .filter_map(|lid| network.line_by_id.get(lid).copied())
                    .collect()
            })
            .collect();

        let mut grid: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
        for (idx, stop) in stops.iter().enumerate() {
            grid.entry(grid_cell_of(stop.coord)).or_default().push(idx);
        }

        let ojol_hub_indices: Vec<usize> = stops
            .iter()
            .enumerate()
            .filter(|(i, stop)| {
                matches!(
                    stop.mode,
                    TransitMode::Mrt | TransitMode::Lrt | TransitMode::Krl
                ) || stop.is_interchange == Some(true)
                    || (stop.mode == TransitMode::Tj
                        && stop_line_indices[*i]
                            .iter()
                            .any(|&li| matches!(lines[li].tier.as_deref(), Some("brt" | "cross"))))
            })
            .map(|(i, _)| i)
            .collect();

        // 1. Stop-to-stop transit edges along every line
        for (line_idx, line) in lines.iter().enumerate() {
            let count = line.stop_ids.len();
            if count < 2 {
                continue;
            }
            let one_way = line.one_way == Some(true);
            let is_loop = line.is_loop == Some(true);

            let mut add_pair = |a_id: &str, b_id: &str| {
                let (Some(&a_idx), Some(&b_idx)) =
                    (network.stop_by_id.get(a_id), network.stop_by_id.get(b_id))
                else {
                    return;
                };
                let dist = round_meters_u32(
                    (haversine_meters(stops[a_idx].coord, stops[b_idx].coord) * 1.12).max(120.0),
                );
                adjacency[a_idx].push(GraphEdge::Ride {
                    from_idx: a_idx,
                    to_idx: b_idx,
                    line_idx,
                    distance_meters: dist,
                });
            };

            for i in 0..(count - 1) {
                add_pair(&line.stop_ids[i], &line.stop_ids[i + 1]);
                if !one_way {
                    add_pair(&line.stop_ids[i + 1], &line.stop_ids[i]);
                }
            }

            if is_loop {
                add_pair(&line.stop_ids[count - 1], &line.stop_ids[0]);
                if !one_way {
                    add_pair(&line.stop_ids[0], &line.stop_ids[count - 1]);
                }
            }
        }

        // 2. Pedestrian transfer links across nearby stops on different lines via spatial grid.
        // At Jakarta's latitude (-6.2 deg), 0.005 deg is ~553m in both axes, so checking 3x3
        // neighboring cells is guaranteed to cover every stop within INTERCHANGE_TRANSFER_RADIUS_M (520m).
        let mut candidates: Vec<usize> = Vec::new();
        for (i, a) in stops.iter().enumerate() {
            let (cx, cy) = grid_cell_of(a.coord);
            candidates.clear();
            for dx in -1..=1 {
                for dy in -1..=1 {
                    if let Some(bucket) = grid.get(&(cx + dx, cy + dy)) {
                        candidates.extend_from_slice(bucket);
                    }
                }
            }
            candidates.sort_unstable();

            let a_lines = &stop_line_indices[i];
            let mut best_per_line: Vec<(usize, usize, f64)> = Vec::new();

            for &j in &candidates {
                if i == j {
                    continue;
                }
                let b_lines = &stop_line_indices[j];
                let shares_line = a_lines.iter().any(|lid| b_lines.contains(lid));
                if shares_line {
                    continue;
                }

                let dist = haversine_meters(a.coord, stops[j].coord);
                if dist > INTERCHANGE_TRANSFER_RADIUS_M {
                    continue;
                }

                for &lid in b_lines {
                    if let Some(entry) = best_per_line.iter_mut().find(|(k, _, _)| *k == lid) {
                        if dist < entry.2 {
                            entry.1 = j;
                            entry.2 = dist;
                        }
                    } else {
                        best_per_line.push((lid, j, dist));
                    }
                }
            }

            let mut used_targets = HashSet::new();
            for (_, target_idx, dist) in best_per_line {
                if !used_targets.insert(target_idx) {
                    continue;
                }
                adjacency[i].push(GraphEdge::Transfer {
                    from_idx: i,
                    to_idx: target_idx,
                    distance_meters: round_meters_u32(dist),
                });
            }
        }

        Self {
            adjacency,
            grid,
            stop_line_indices,
            ojol_hub_indices,
        }
    }

    fn query_grid_radius(&self, coord: Coord, radius_cells: i32) -> Vec<usize> {
        let (cx, cy) = grid_cell_of(coord);
        let mut out = Vec::new();
        for dx in -radius_cells..=radius_cells {
            for dy in -radius_cells..=radius_cells {
                if let Some(bucket) = self.grid.get(&(cx + dx, cy + dy)) {
                    out.extend_from_slice(bucket);
                }
            }
        }
        out
    }
}

fn estimate_transit_leg_fare(line: &TransitLine, distance_meters: u32) -> [u64; 2] {
    if line.mode == TransitMode::Mikrotrans {
        return [0, 0];
    }
    let km = ((distance_meters as f64) / 1000.0).max(1.0);
    if let Some(fare_per_km) = line.fare_per_km_idr {
        if fare_per_km > 0.0 {
            let raw = (line.base_fare_idr as f64) + (km - 2.0).max(0.0) * fare_per_km;
            let cap = if line.mode == TransitMode::Mrt {
                14_000.0
            } else {
                20_000.0
            };
            let fare = round_to_500(raw.min(cap));
            return [fare, fare];
        }
    }
    [line.base_fare_idr, line.base_fare_idr]
}

fn get_line_wait_range(line: &TransitLine, after_hours: bool) -> [u32; 2] {
    if after_hours && line.operating_hours.is_24h == Some(true) {
        return [18, 32];
    }
    line.headway_min
}

fn estimate_ride_minutes(
    mode: TransitMode,
    distance_meters: u32,
    closed_warning: bool,
) -> [u32; 2] {
    let speed = mode_speed_kmh(mode);
    let km = ((distance_meters as f64) / 1000.0).max(0.25);
    let low = ((km / (speed * 1.12)) * 60.0).floor().max(1.0) as u32;
    let variance = match mode {
        TransitMode::Mikrotrans => 1.35,
        TransitMode::Tj => 1.24,
        _ => 1.14,
    };
    let high = ((km / (speed / variance)) * 60.0)
        .ceil()
        .max((low + 1) as f64) as u32;
    if closed_warning {
        [low, high + 6]
    } else {
        [low, high]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AccessKind {
    Walk,
    OjolMoto,
    OjolCar,
}

#[derive(Debug, Clone)]
struct AccessOption {
    stop_idx: usize,
    kind: AccessKind,
    distance_meters: u32,
    duration_min: [u32; 2],
    fare_idr: [u64; 2],
    dipml: Option<DipmlLegInfo>,
}

struct OjolDipmlEstimate {
    distance_meters: u32,
    duration_min: [u32; 2],
    fare_idr: [u64; 2],
    dipml: DipmlLegInfo,
}

#[allow(clippy::too_many_arguments)]
fn build_ojol_estimate_with_dipml(
    dipml: &DipmlTraffic,
    dipml_ctx: &DipmlContext,
    kind: AccessKind,
    straight_meters: f64,
    from_coord: Coord,
    to_coord: Coord,
    conditions: &HashSet<ConditionId>,
    after_hours: bool,
) -> OjolDipmlEstimate {
    let raining = conditions.contains(&ConditionId::Raining);
    let in_hurry = conditions.contains(&ConditionId::InHurry);

    let (mode, distance_meters, fare_idr, pickup_low, pickup_high, ride_low, ride_high) = match kind
    {
        AccessKind::OjolMoto => {
            let est = estimate_ojol_moto(
                straight_meters,
                OjolMotoOptions {
                    in_hurry,
                    after_hours,
                },
            );
            let p_low: u32 = if in_hurry { 2 } else { 3 };
            let p_high: u32 = if after_hours { 8 } else { 6 };
            let r_low = est.duration_min[0].saturating_sub(p_low).max(1);
            let r_high = est.duration_min[1].saturating_sub(p_high).max(r_low + 1);
            (
                TransitMode::OjolMoto,
                est.distance_meters,
                est.fare_idr,
                p_low,
                p_high,
                r_low,
                r_high,
            )
        }
        AccessKind::OjolCar => {
            // Respect live/voted rain tier for fare surge & pickup wait while using dry ride speed
            // as DipML base to avoid double-counting rain slowdown.
            let seg_rain_tier = if raining {
                RainTier::Heavy
            } else {
                resolve_leg_rain_tier(&[from_coord, to_coord], dipml_ctx)
            };
            let car_raining = seg_rain_tier != RainTier::None;
            let car_heavy = seg_rain_tier == RainTier::Heavy;
            let est_fare = estimate_ojol_car(
                straight_meters,
                OjolCarOptions {
                    raining: car_raining,
                    heavy_rain: car_heavy,
                    after_hours,
                },
            );
            let est_dry = if car_raining {
                estimate_ojol_car(
                    straight_meters,
                    OjolCarOptions {
                        raining: false,
                        heavy_rain: false,
                        after_hours,
                    },
                )
            } else {
                est_fare
            };
            let dry_p_low: u32 = 4;
            let dry_p_high: u32 = if after_hours { 9 } else { 8 };
            let p_low: u32 = if car_heavy {
                6
            } else if car_raining {
                5
            } else {
                dry_p_low
            };
            let p_high: u32 = if car_heavy {
                12
            } else if car_raining {
                10
            } else {
                dry_p_high
            };
            let r_low = est_dry.duration_min[0].saturating_sub(dry_p_low).max(1);
            let r_high = est_dry.duration_min[1]
                .saturating_sub(dry_p_high)
                .max(r_low + 1);
            (
                TransitMode::OjolCar,
                est_fare.distance_meters,
                est_fare.fare_idr,
                p_low,
                p_high,
                r_low,
                r_high,
            )
        }
        AccessKind::Walk => unreachable!(),
    };

    let adjusted = dipml.evaluate_leg_dipml(
        mode,
        None,
        &[from_coord, to_coord],
        None,
        dipml_ctx,
        ride_low,
        ride_high,
        pickup_low,
        pickup_high,
    );

    OjolDipmlEstimate {
        distance_meters,
        duration_min: adjusted.duration_min,
        fare_idr,
        dipml: adjusted.dipml,
    }
}

fn dedupe_by_line_coverage(
    graph: &RoutingGraph,
    sorted: Vec<(usize, f64)>,
    limit: usize,
) -> Vec<(usize, f64)> {
    let mut picked = Vec::with_capacity(limit);
    let mut covered_lines: HashSet<usize> = HashSet::new();
    for (stop_idx, dist) in sorted {
        let line_idxs = &graph.stop_line_indices[stop_idx];
        let has_new_line = line_idxs.iter().any(|li| !covered_lines.contains(li));
        if !has_new_line {
            continue;
        }
        picked.push((stop_idx, dist));
        for &li in line_idxs {
            covered_lines.insert(li);
        }
        if picked.len() >= limit {
            break;
        }
    }
    picked
}

#[allow(clippy::too_many_arguments)]
fn build_access_options(
    network: &TransitNetwork,
    graph: &RoutingGraph,
    dipml: &DipmlTraffic,
    dipml_ctx: &DipmlContext,
    coord: Coord,
    kind: AccessKind,
    conditions: &HashSet<ConditionId>,
    after_hours: bool,
    is_destination: bool,
) -> Vec<AccessOption> {
    let stops = network.stops();
    let raining = conditions.contains(&ConditionId::Raining);
    let heavy_bags = conditions.contains(&ConditionId::HeavyBags);

    if kind == AccessKind::Walk {
        let local_indices = graph.query_grid_radius(coord, 4); // ~2.2km window
        let mut sorted: Vec<(usize, f64)> = if !local_indices.is_empty() {
            local_indices
                .into_iter()
                .map(|i| (i, haversine_meters(coord, stops[i].coord)))
                .collect()
        } else {
            stops
                .iter()
                .enumerate()
                .map(|(i, stop)| (i, haversine_meters(coord, stop.coord)))
                .collect()
        };
        sorted.sort_by(|a, b| {
            a.1.total_cmp(&b.1)
                .then_with(|| stops[a.0].id.cmp(&stops[b.0].id))
        });

        let in_radius: Vec<(usize, f64)> = sorted
            .iter()
            .copied()
            .filter(|&(_, dist)| dist <= MAX_WALK_ACCESS_M)
            .collect();
        let picked = if !in_radius.is_empty() {
            dedupe_by_line_coverage(graph, in_radius, 8)
        } else {
            sorted.into_iter().take(3).collect()
        };

        return picked
            .into_iter()
            .map(|(stop_idx, dist)| {
                let dm = round_meters_u32(dist);
                let seg_rain = if raining {
                    RainTier::Heavy
                } else {
                    resolve_leg_rain_tier(&[coord, stops[stop_idx].coord], dipml_ctx)
                };
                AccessOption {
                    stop_idx,
                    kind: AccessKind::Walk,
                    distance_meters: dm,
                    duration_min: estimate_walk_minutes(
                        dm as f64,
                        WalkOptions {
                            heavy_bags,
                            raining: seg_rain != RainTier::None,
                            heavy_rain: seg_rain == RainTier::Heavy,
                        },
                    ),
                    fare_idr: [0, 0],
                    dipml: None,
                }
            })
            .collect();
    }

    let mut eligible: Vec<(usize, f64, f64)> = graph
        .ojol_hub_indices
        .iter()
        .copied()
        .filter_map(|i| {
            let stop = &stops[i];
            let dist = haversine_meters(coord, stop.coord);
            if !(OJOL_BRIDGE_THRESHOLD_M..=OJOL_HUB_RADIUS_M).contains(&dist) {
                return None;
            }
            let bonus = if matches!(
                stop.mode,
                TransitMode::Mrt | TransitMode::Krl | TransitMode::Lrt
            ) {
                600.0
            } else if stop.is_interchange == Some(true) {
                350.0
            } else {
                0.0
            };
            Some((i, dist, dist - bonus))
        })
        .collect();

    eligible.sort_by(|a, b| {
        a.2.total_cmp(&b.2)
            .then_with(|| stops[a.0].id.cmp(&stops[b.0].id))
    });

    let eligible_pairs: Vec<(usize, f64)> = eligible.into_iter().map(|(i, d, _)| (i, d)).collect();
    let picked = dedupe_by_line_coverage(graph, eligible_pairs, 6);
    picked
        .into_iter()
        .map(|(stop_idx, dist)| {
            let from_coord = if is_destination {
                stops[stop_idx].coord
            } else {
                coord
            };
            let to_coord = if is_destination {
                coord
            } else {
                stops[stop_idx].coord
            };
            let est = build_ojol_estimate_with_dipml(
                dipml,
                dipml_ctx,
                kind,
                dist,
                from_coord,
                to_coord,
                conditions,
                after_hours,
            );
            AccessOption {
                stop_idx,
                kind,
                distance_meters: est.distance_meters,
                duration_min: est.duration_min,
                fare_idr: est.fare_idr,
                dipml: Some(est.dipml),
            }
        })
        .collect()
}

#[derive(Debug, Clone, Copy)]
struct SearchProfile {
    id: &'static str,
    walk_penalty: f64,
    transfer_penalty: f64,
    fare_penalty_per_1k: f64,
    time_penalty_per_min: f64,
    mikrotrans_penalty: f64,
    crowd_hub_penalty: f64,
    closed_line_penalty: f64,
    night_bonus: f64,
    max_transfers: u32,
}

const SEARCH_PROFILES: &[SearchProfile] = &[
    SearchProfile {
        id: "balanced",
        walk_penalty: 0.018,
        transfer_penalty: 9.0,
        fare_penalty_per_1k: 0.45,
        time_penalty_per_min: 1.0,
        mikrotrans_penalty: 3.5,
        crowd_hub_penalty: 0.0,
        closed_line_penalty: 90.0,
        night_bonus: 0.0,
        max_transfers: 2,
    },
    SearchProfile {
        id: "fastest",
        walk_penalty: 0.008,
        transfer_penalty: 5.0,
        fare_penalty_per_1k: 0.1,
        time_penalty_per_min: 1.5,
        mikrotrans_penalty: 8.0,
        crowd_hub_penalty: 0.0,
        closed_line_penalty: 120.0,
        night_bonus: 0.0,
        max_transfers: 3,
    },
    SearchProfile {
        id: "cheapest",
        walk_penalty: 0.012,
        transfer_penalty: 4.0,
        fare_penalty_per_1k: 2.2,
        time_penalty_per_min: 0.45,
        mikrotrans_penalty: -2.0,
        crowd_hub_penalty: 0.0,
        closed_line_penalty: 80.0,
        night_bonus: 0.0,
        max_transfers: 3,
    },
    SearchProfile {
        id: "least-walk",
        walk_penalty: 0.085,
        transfer_penalty: 10.0,
        fare_penalty_per_1k: 0.25,
        time_penalty_per_min: 0.85,
        mikrotrans_penalty: 0.0,
        crowd_hub_penalty: 0.0,
        closed_line_penalty: 95.0,
        night_bonus: 0.0,
        max_transfers: 2,
    },
    SearchProfile {
        id: "fewest-transfers",
        walk_penalty: 0.02,
        transfer_penalty: 38.0,
        fare_penalty_per_1k: 0.3,
        time_penalty_per_min: 0.9,
        mikrotrans_penalty: 4.0,
        crowd_hub_penalty: 0.0,
        closed_line_penalty: 95.0,
        night_bonus: 0.0,
        max_transfers: 2,
    },
    SearchProfile {
        id: "calm",
        walk_penalty: 0.022,
        transfer_penalty: 16.0,
        fare_penalty_per_1k: 0.3,
        time_penalty_per_min: 0.95,
        mikrotrans_penalty: 2.0,
        crowd_hub_penalty: 22.0,
        closed_line_penalty: 95.0,
        night_bonus: 0.0,
        max_transfers: 2,
    },
    SearchProfile {
        id: "night-safe",
        walk_penalty: 0.016,
        transfer_penalty: 9.0,
        fare_penalty_per_1k: 0.35,
        time_penalty_per_min: 1.0,
        mikrotrans_penalty: 6.0,
        crowd_hub_penalty: 0.0,
        closed_line_penalty: 260.0,
        night_bonus: -14.0,
        max_transfers: 2,
    },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum StateSlot {
    Start,
    Transfer,
    Line(usize),
}

#[derive(Debug, Clone)]
struct SearchNode {
    stop_idx: usize,
    slot: StateSlot,
    transfers_used: u32,
    prev_node: Option<usize>,
    edge: Option<GraphEdge>,
    origin_access_idx: usize,
}

#[derive(Debug, Clone, Copy)]
struct HeapEntry {
    cost: f64,
    node_idx: usize,
}

impl PartialEq for HeapEntry {
    fn eq(&self, other: &Self) -> bool {
        self.cost == other.cost && self.node_idx == other.node_idx
    }
}

impl Eq for HeapEntry {}

impl PartialOrd for HeapEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for HeapEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // Reverse ordering for min-heap
        other
            .cost
            .total_cmp(&self.cost)
            .then_with(|| other.node_idx.cmp(&self.node_idx))
    }
}

struct GraphSolution {
    origin_access: AccessOption,
    egress: AccessOption,
    edges: Vec<GraphEdge>,
}

#[allow(clippy::too_many_arguments)]
fn search_graph(
    network: &TransitNetwork,
    graph: &RoutingGraph,
    dipml: &DipmlTraffic,
    dipml_ctx: &DipmlContext,
    line_flood_penalty: &HashMap<usize, f64>,
    origins: &[AccessOption],
    destinations: &[AccessOption],
    profile: &SearchProfile,
    conditions: &HashSet<ConditionId>,
    hour: f64,
    after_hours: bool,
) -> Option<GraphSolution> {
    if origins.is_empty() || destinations.is_empty() {
        return None;
    }

    let stops = network.stops();
    let lines = network.lines();
    let heavy_bags = conditions.contains(&ConditionId::HeavyBags);
    let raining = conditions.contains(&ConditionId::Raining);
    let transfer_walk_opts = WalkOptions {
        heavy_bags,
        raining,
        heavy_rain: raining,
    };

    let mut dest_map: HashMap<usize, usize> = HashMap::new();
    for (d_idx, d) in destinations.iter().enumerate() {
        dest_map
            .entry(d.stop_idx)
            .and_modify(|existing_idx| {
                if d.distance_meters < destinations[*existing_idx].distance_meters {
                    *existing_idx = d_idx;
                }
            })
            .or_insert(d_idx);
    }

    let mut best_cost: HashMap<(usize, StateSlot), f64> = HashMap::new();
    let mut nodes: Vec<SearchNode> = Vec::new();
    let mut heap: BinaryHeap<HeapEntry> = BinaryHeap::new();

    for (o_idx, acc) in origins.iter().enumerate() {
        let avg_dur = ((acc.duration_min[0] + acc.duration_min[1]) as f64) / 2.0;
        let avg_fare = ((acc.fare_idr[0] + acc.fare_idr[1]) as f64) / 2.0;
        let walk_pen = if acc.kind == AccessKind::Walk {
            (acc.distance_meters as f64) * profile.walk_penalty
        } else {
            0.0
        };
        let init_cost = avg_dur * profile.time_penalty_per_min
            + walk_pen
            + (avg_fare / 1000.0) * profile.fare_penalty_per_1k;

        let key = (acc.stop_idx, StateSlot::Start);
        if best_cost.get(&key).is_some_and(|&c| c <= init_cost) {
            continue;
        }
        best_cost.insert(key, init_cost);
        let node_idx = nodes.len();
        nodes.push(SearchNode {
            stop_idx: acc.stop_idx,
            slot: StateSlot::Start,
            transfers_used: 0,
            prev_node: None,
            edge: None,
            origin_access_idx: o_idx,
        });
        heap.push(HeapEntry {
            cost: init_cost,
            node_idx,
        });
    }

    let mut best_solution: Option<(usize, usize, f64)> = None;
    let mut pops: usize = 0;

    while let Some(HeapEntry { cost, node_idx }) = heap.pop() {
        if pops >= MAX_DIJKSTRA_POPS {
            break;
        }
        pops += 1;
        let cur = nodes[node_idx].clone();
        let cur_key = (cur.stop_idx, cur.slot);
        if cost > best_cost.get(&cur_key).copied().unwrap_or(f64::INFINITY) {
            continue;
        }
        if best_solution.is_some_and(|(_, _, total)| cost >= total) {
            break;
        }

        let cur_line_idx = match cur.slot {
            StateSlot::Line(li) => Some(li),
            StateSlot::Start | StateSlot::Transfer => None,
        };

        if let (Some(&d_idx), Some(_)) = (dest_map.get(&cur.stop_idx), cur_line_idx) {
            let egress = &destinations[d_idx];
            let e_dur = ((egress.duration_min[0] + egress.duration_min[1]) as f64) / 2.0;
            let e_fare = ((egress.fare_idr[0] + egress.fare_idr[1]) as f64) / 2.0;
            let e_walk_pen = if egress.kind == AccessKind::Walk {
                (egress.distance_meters as f64) * profile.walk_penalty
            } else {
                0.0
            };
            let total = cost
                + e_dur * profile.time_penalty_per_min
                + e_walk_pen
                + (e_fare / 1000.0) * profile.fare_penalty_per_1k;
            if best_solution.is_none_or(|(_, _, prev_total)| total < prev_total) {
                best_solution = Some((node_idx, d_idx, total));
            }
        }

        for edge in &graph.adjacency[cur.stop_idx] {
            match *edge {
                GraphEdge::Transfer {
                    to_idx,
                    distance_meters,
                    ..
                } => {
                    if cur_line_idx.is_none() || cur.transfers_used >= profile.max_transfers {
                        continue;
                    }
                    let walk_range =
                        estimate_walk_minutes(distance_meters as f64, transfer_walk_opts);
                    let walk_min = ((walk_range[0] + walk_range[1]) as f64) / 2.0;
                    let crowd_extra = if network.crowded_hub_ids.contains(&stops[to_idx].id) {
                        profile.crowd_hub_penalty
                    } else {
                        0.0
                    };
                    let add_cost = (walk_min * profile.time_penalty_per_min
                        + (distance_meters as f64) * profile.walk_penalty
                        + crowd_extra)
                        .max(0.0);
                    let next_cost = cost + add_cost;
                    let next_key = (to_idx, StateSlot::Transfer);
                    if next_cost < best_cost.get(&next_key).copied().unwrap_or(f64::INFINITY) {
                        best_cost.insert(next_key, next_cost);
                        let next_idx = nodes.len();
                        nodes.push(SearchNode {
                            stop_idx: to_idx,
                            slot: StateSlot::Transfer,
                            transfers_used: cur.transfers_used + 1,
                            prev_node: Some(node_idx),
                            edge: Some(edge.clone()),
                            origin_access_idx: cur.origin_access_idx,
                        });
                        heap.push(HeapEntry {
                            cost: next_cost,
                            node_idx: next_idx,
                        });
                    }
                }
                GraphEdge::Ride {
                    from_idx,
                    to_idx,
                    line_idx,
                    distance_meters,
                } => {
                    let line = &lines[line_idx];
                    let is_boarding = cur_line_idx != Some(line_idx);
                    let extra_transfers = u32::from(is_boarding && cur_line_idx.is_some());
                    let next_transfers = cur.transfers_used + extra_transfers;
                    if next_transfers > profile.max_transfers {
                        continue;
                    }

                    let is_open = is_line_open_at_hour(line, hour);
                    let ride_range = estimate_ride_minutes(line.mode, distance_meters, !is_open);
                    let edge_mid_coord = Some([
                        (stops[from_idx].coord[0] + stops[to_idx].coord[0]) / 2.0,
                        (stops[from_idx].coord[1] + stops[to_idx].coord[1]) / 2.0,
                    ]);
                    let line_mult =
                        dipml.get_line_traffic_multiplier(line, dipml_ctx, edge_mid_coord);
                    let avg_ride = (((ride_range[0] + ride_range[1]) as f64) / 2.0) * line_mult;

                    let mut add_cost = avg_ride * profile.time_penalty_per_min;
                    if is_boarding {
                        let wait = get_line_wait_range(line, after_hours);
                        let avg_wait = ((wait[0] + wait[1]) as f64) / 2.0;
                        let base_fare_k = (line.base_fare_idr as f64) / 1000.0;
                        add_cost += avg_wait * 0.6 * profile.time_penalty_per_min;
                        add_cost += base_fare_k * profile.fare_penalty_per_1k;
                        if extra_transfers > 0 {
                            add_cost += profile.transfer_penalty;
                        }
                        if line.mode == TransitMode::Mikrotrans {
                            add_cost += profile.mikrotrans_penalty;
                        }
                        if !is_open {
                            add_cost += profile.closed_line_penalty;
                        }
                        if after_hours && line.operating_hours.is_24h == Some(true) {
                            add_cost += profile.night_bonus;
                        }
                        if dipml.is_line_cfd_active(line, dipml_ctx) {
                            add_cost +=
                                (CFD_ADDED_MINUTES_TJ as f64) * profile.time_penalty_per_min;
                        }
                        if let Some(&flood_pen) = line_flood_penalty.get(&line_idx) {
                            if flood_pen > 0.0 {
                                add_cost += flood_pen * 0.5;
                            }
                        }
                    } else {
                        let fpk = line.fare_per_km_idr.unwrap_or(0.0);
                        add_cost += ((fpk * ((distance_meters as f64) / 1000.0)) / 1000.0)
                            * profile.fare_penalty_per_1k;
                    }

                    let next_cost = cost + add_cost.max(0.0);
                    let next_key = (to_idx, StateSlot::Line(line_idx));
                    if next_cost < best_cost.get(&next_key).copied().unwrap_or(f64::INFINITY) {
                        best_cost.insert(next_key, next_cost);
                        let next_idx = nodes.len();
                        nodes.push(SearchNode {
                            stop_idx: to_idx,
                            slot: StateSlot::Line(line_idx),
                            transfers_used: next_transfers,
                            prev_node: Some(node_idx),
                            edge: Some(edge.clone()),
                            origin_access_idx: cur.origin_access_idx,
                        });
                        heap.push(HeapEntry {
                            cost: next_cost,
                            node_idx: next_idx,
                        });
                    }
                }
            }
        }
    }

    let (end_node_idx, dest_idx, _) = best_solution?;
    let origin_access_idx = nodes[end_node_idx].origin_access_idx;

    let mut edges = Vec::new();
    let mut ptr = Some(end_node_idx);
    while let Some(idx) = ptr {
        if let Some(edge) = nodes[idx].edge.clone() {
            edges.push(edge);
        }
        ptr = nodes[idx].prev_node;
    }
    edges.reverse();

    Some(GraphSolution {
        origin_access: origins[origin_access_idx].clone(),
        egress: destinations[dest_idx].clone(),
        edges,
    })
}

struct AccessLegEndpoints<'a> {
    from: (&'a str, Coord),
    to: (&'a str, Coord),
    deep_link_label: &'a str,
    is_origin: bool,
}

fn make_access_leg(
    id: String,
    acc: &AccessOption,
    endpoints: AccessLegEndpoints<'_>,
    dipml: &DipmlTraffic,
    dipml_ctx: &DipmlContext,
) -> RouteLeg {
    let (from_name, from_coord) = endpoints.from;
    let (to_name, to_coord) = endpoints.to;
    let target_label_for_deep_link = endpoints.deep_link_label;
    let is_origin = endpoints.is_origin;
    match acc.kind {
        AccessKind::Walk => {
            let walk_dipml = dipml.evaluate_leg_dipml(
                TransitMode::Walk,
                None,
                &[from_coord, to_coord],
                None,
                dipml_ctx,
                acc.duration_min[0],
                acc.duration_min[1],
                0,
                0,
            );
            RouteLeg {
                id,
                mode: TransitMode::Walk,
                line_id: None,
                line_code: None,
                line_name: None,
                color: mode_color(TransitMode::Walk).to_string(),
                from_name: from_name.to_string(),
                to_name: to_name.to_string(),
                stop_count: None,
                distance_meters: acc.distance_meters,
                duration_min: acc.duration_min,
                wait_min: None,
                fare_idr: [0, 0],
                geometry: vec![from_coord, to_coord],
                is_hail_anywhere: None,
                direction_hint: None,
                low_confidence_wait: None,
                closed_warning: None,
                deep_link: None,
                dipml: Some(walk_dipml.dipml),
            }
        }
        AccessKind::OjolMoto => RouteLeg {
            id,
            mode: TransitMode::OjolMoto,
            line_id: None,
            line_code: Some("GoRide / GrabBike".to_string()),
            line_name: Some(
                if is_origin {
                    "Motorcycle bridge to stop"
                } else {
                    "Motorcycle bridge to destination"
                }
                .to_string(),
            ),
            color: mode_color(TransitMode::OjolMoto).to_string(),
            from_name: from_name.to_string(),
            to_name: to_name.to_string(),
            stop_count: None,
            distance_meters: acc.distance_meters,
            duration_min: acc.duration_min,
            wait_min: None,
            fare_idr: acc.fare_idr,
            geometry: vec![from_coord, to_coord],
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: Some(build_ojol_deep_links(
                from_coord,
                from_name,
                to_coord,
                target_label_for_deep_link,
                false,
            )),
            dipml: acc.dipml.clone(),
        },
        AccessKind::OjolCar => RouteLeg {
            id,
            mode: TransitMode::OjolCar,
            line_id: None,
            line_code: Some("GoCar / GrabCar".to_string()),
            line_name: Some(
                if is_origin {
                    "Car bridge to stop"
                } else {
                    "Car bridge to destination"
                }
                .to_string(),
            ),
            color: mode_color(TransitMode::OjolCar).to_string(),
            from_name: from_name.to_string(),
            to_name: to_name.to_string(),
            stop_count: None,
            distance_meters: acc.distance_meters,
            duration_min: acc.duration_min,
            wait_min: None,
            fare_idr: acc.fare_idr,
            geometry: vec![from_coord, to_coord],
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: Some(build_ojol_deep_links(
                from_coord,
                from_name,
                to_coord,
                target_label_for_deep_link,
                true,
            )),
            dipml: acc.dipml.clone(),
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn materialize_legs(
    network: &TransitNetwork,
    dipml: &DipmlTraffic,
    dipml_ctx: &DipmlContext,
    solution: &GraphSolution,
    request: &RouteRequest,
    conditions: &HashSet<ConditionId>,
    hour: f64,
    after_hours: bool,
    route_key: &str,
) -> Vec<RouteLeg> {
    let stops = network.stops();
    let lines = network.lines();
    let heavy_bags = conditions.contains(&ConditionId::HeavyBags);
    let raining = conditions.contains(&ConditionId::Raining);

    let mut legs = Vec::new();
    let mut leg_counter = 0usize;

    if solution.origin_access.distance_meters >= 35 {
        let stop = &stops[solution.origin_access.stop_idx];
        legs.push(make_access_leg(
            format!("{route_key}-l{leg_counter}"),
            &solution.origin_access,
            AccessLegEndpoints {
                from: (&request.origin.label, request.origin.coord),
                to: (&stop.name, stop.coord),
                deep_link_label: &stop.name,
                is_origin: true,
            },
            dipml,
            dipml_ctx,
        ));
        leg_counter += 1;
    }

    let mut run: Option<(usize, usize, usize, u32, u32)> = None; // (line_idx, start_idx, end_idx, stops, dist)

    let flush_run = |run_slot: &mut Option<(usize, usize, usize, u32, u32)>,
                     legs: &mut Vec<RouteLeg>,
                     leg_counter: &mut usize| {
        let Some((line_idx, start_idx, end_idx, stop_count, run_dist)) = run_slot.take() else {
            return;
        };
        let line = &lines[line_idx];
        let from_stop = &stops[start_idx];
        let to_stop = &stops[end_idx];

        let primary_path: &[Coord] = line.paths.first().map(Vec::as_slice).unwrap_or(&[]);
        let sliced = slice_polyline_between_coords(
            primary_path,
            from_stop.coord,
            to_stop.coord,
            SliceOptions {
                is_loop: line.is_loop == Some(true),
                one_way: line.one_way == Some(true),
            },
        );
        let dist = run_dist.max(sliced.distance_meters);
        let closed_warning = !is_line_open_at_hour(line, hour);
        let base_duration_min = estimate_ride_minutes(line.mode, dist, closed_warning);
        let wait_min = get_line_wait_range(line, after_hours);
        let fare_idr = estimate_transit_leg_fare(line, dist);
        let is_mikro = line.mode == TransitMode::Mikrotrans;

        let dipml_res = dipml.evaluate_leg_dipml(
            line.mode,
            Some(&line.id),
            &sliced.geometry,
            Some(line),
            dipml_ctx,
            base_duration_min[0],
            base_duration_min[1],
            0,
            0,
        );

        legs.push(RouteLeg {
            id: format!("{route_key}-l{}", *leg_counter),
            mode: line.mode,
            line_id: Some(line.id.clone()),
            line_code: Some(line.code.clone()),
            line_name: Some(line.name.clone()),
            color: line.color.clone(),
            from_name: from_stop.name.clone(),
            to_name: to_stop.name.clone(),
            stop_count: Some(stop_count.max(1)),
            distance_meters: dist,
            duration_min: dipml_res.duration_min,
            wait_min: Some(wait_min),
            fare_idr,
            geometry: sliced.geometry,
            is_hail_anywhere: is_mikro.then_some(true),
            direction_hint: line.direction_note.clone(),
            low_confidence_wait: is_mikro.then_some(true),
            closed_warning: closed_warning.then_some(true),
            deep_link: None,
            dipml: Some(dipml_res.dipml),
        });
        *leg_counter += 1;
    };

    for edge in &solution.edges {
        match *edge {
            GraphEdge::Transfer {
                from_idx,
                to_idx,
                distance_meters,
            } => {
                flush_run(&mut run, &mut legs, &mut leg_counter);
                if distance_meters >= 25 {
                    let from_stop = &stops[from_idx];
                    let to_stop = &stops[to_idx];
                    let seg_rain = if raining {
                        RainTier::Heavy
                    } else {
                        resolve_leg_rain_tier(&[from_stop.coord, to_stop.coord], dipml_ctx)
                    };
                    let walk_dur = estimate_walk_minutes(
                        distance_meters as f64,
                        WalkOptions {
                            heavy_bags,
                            raining: seg_rain != RainTier::None,
                            heavy_rain: seg_rain == RainTier::Heavy,
                        },
                    );
                    let walk_dipml = dipml.evaluate_leg_dipml(
                        TransitMode::Walk,
                        None,
                        &[from_stop.coord, to_stop.coord],
                        None,
                        dipml_ctx,
                        walk_dur[0],
                        walk_dur[1],
                        0,
                        0,
                    );
                    legs.push(RouteLeg {
                        id: format!("{route_key}-l{leg_counter}"),
                        mode: TransitMode::Walk,
                        line_id: None,
                        line_code: None,
                        line_name: None,
                        color: mode_color(TransitMode::Walk).to_string(),
                        from_name: from_stop.name.clone(),
                        to_name: to_stop.name.clone(),
                        stop_count: None,
                        distance_meters,
                        duration_min: walk_dur,
                        wait_min: None,
                        fare_idr: [0, 0],
                        geometry: vec![from_stop.coord, to_stop.coord],
                        is_hail_anywhere: None,
                        direction_hint: None,
                        low_confidence_wait: None,
                        closed_warning: None,
                        deep_link: None,
                        dipml: Some(walk_dipml.dipml),
                    });
                    leg_counter += 1;
                }
            }
            GraphEdge::Ride {
                from_idx,
                to_idx,
                line_idx,
                distance_meters,
            } => {
                if let Some((cur_line, _, ref mut cur_end, ref mut cur_stops, ref mut cur_dist)) =
                    run
                {
                    if cur_line == line_idx {
                        *cur_end = to_idx;
                        *cur_stops += 1;
                        *cur_dist += distance_meters;
                        continue;
                    }
                }
                flush_run(&mut run, &mut legs, &mut leg_counter);
                run = Some((line_idx, from_idx, to_idx, 1, distance_meters));
            }
        }
    }
    flush_run(&mut run, &mut legs, &mut leg_counter);

    if solution.egress.distance_meters >= 35 {
        let stop = &stops[solution.egress.stop_idx];
        legs.push(make_access_leg(
            format!("{route_key}-l{leg_counter}"),
            &solution.egress,
            AccessLegEndpoints {
                from: (&stop.name, stop.coord),
                to: (&request.destination.label, request.destination.coord),
                deep_link_label: &request.destination.label,
                is_origin: false,
            },
            dipml,
            dipml_ctx,
        ));
    }

    legs
}

const JAKLINGKO_FARE_CAP_IDR: u64 = 10_000;

struct LegStats {
    total_duration_min: [u32; 2],
    total_fare_idr: [u64; 2],
    total_walk_meters: u32,
    transfers: u32,
    jaklingko_capped: bool,
}

fn summarize_legs(legs: &[RouteLeg]) -> LegStats {
    let mut dur_low: u32 = 0;
    let mut dur_high: u32 = 0;
    let mut transit_fare_low: u64 = 0;
    let mut transit_fare_high: u64 = 0;
    let mut ojol_fare_low: u64 = 0;
    let mut ojol_fare_high: u64 = 0;
    let mut total_walk_meters: u32 = 0;
    let mut ride_leg_count: u32 = 0;
    let mut transit_wait_count: u32 = 0;
    let mut prev_non_walk_mode: Option<TransitMode> = None;
    let mut has_tj = false;
    let mut has_mrt_or_lrt = false;

    for leg in legs {
        if let Some(wait) = leg.wait_min {
            transit_wait_count += 1;
            dur_low += leg.duration_min[0] + ((wait[0] as f64) * 0.4).round() as u32;
            let high_wait_share = if transit_wait_count == 1 { 0.78 } else { 0.55 };
            let blended_wait =
                (wait[0] as f64) * (1.0 - high_wait_share) + (wait[1] as f64) * high_wait_share;
            dur_high += leg.duration_min[1] + blended_wait.round() as u32;
        } else {
            dur_low += leg.duration_min[0];
            dur_high += leg.duration_min[1];
        }
        if leg.mode == TransitMode::Walk {
            total_walk_meters += leg.distance_meters;
            continue;
        }
        ride_leg_count += 1;
        match leg.mode {
            TransitMode::OjolMoto | TransitMode::OjolCar => {
                ojol_fare_low += leg.fare_idr[0];
                ojol_fare_high += leg.fare_idr[1];
            }
            TransitMode::Tj => {
                has_tj = true;
                // Consecutive TransJakarta legs (ignoring walk transfers) share one Rp3,500 fare.
                if prev_non_walk_mode != Some(TransitMode::Tj) {
                    transit_fare_low += leg.fare_idr[0];
                    transit_fare_high += leg.fare_idr[1];
                }
            }
            TransitMode::Mrt | TransitMode::Lrt => {
                has_mrt_or_lrt = true;
                transit_fare_low += leg.fare_idr[0];
                transit_fare_high += leg.fare_idr[1];
            }
            TransitMode::Mikrotrans | TransitMode::Krl => {
                transit_fare_low += leg.fare_idr[0];
                transit_fare_high += leg.fare_idr[1];
            }
            TransitMode::Walk => unreachable!(),
        }
        prev_non_walk_mode = Some(leg.mode);
    }

    let jaklingko_capped = has_tj && has_mrt_or_lrt && transit_fare_high > JAKLINGKO_FARE_CAP_IDR;
    let final_transit_low = if jaklingko_capped {
        transit_fare_low.min(JAKLINGKO_FARE_CAP_IDR)
    } else {
        transit_fare_low
    };
    let final_fare_low = final_transit_low + ojol_fare_low;
    let final_fare_high = transit_fare_high + ojol_fare_high;

    let final_low = dur_low.max(1);
    let final_high = dur_high.max(dur_low + 1);
    LegStats {
        total_duration_min: [final_low, final_high],
        total_fare_idr: [final_fare_low, final_fare_high],
        total_walk_meters,
        transfers: ride_leg_count.saturating_sub(1),
        jaklingko_capped,
    }
}

fn signature_of_legs(legs: &[RouteLeg]) -> String {
    let parts: Vec<&str> = legs
        .iter()
        .filter(|l| l.mode != TransitMode::Walk)
        .map(|l| l.line_id.as_deref().unwrap_or_else(|| l.mode.as_str()))
        .collect();
    if parts.is_empty() {
        "walk-only".to_string()
    } else {
        parts.join(">")
    }
}

fn leg_live_wet(leg: &RouteLeg, dipml_ctx: &DipmlContext) -> bool {
    if dipml_ctx.user_raining {
        return false;
    }
    let has_alert = leg.dipml.as_ref().is_some_and(|d| d.storm_alert.is_some());
    if dipml_ctx.has_per_location_weather {
        leg.dipml
            .as_ref()
            .is_some_and(|d| d.leg_raining == Some(true))
            || has_alert
    } else {
        dipml_ctx.rain_tier != RainTier::None || has_alert
    }
}

fn leg_live_heavy(leg: &RouteLeg, dipml_ctx: &DipmlContext) -> bool {
    if dipml_ctx.user_raining {
        return false;
    }
    let has_alert = leg.dipml.as_ref().is_some_and(|d| d.storm_alert.is_some());
    if dipml_ctx.has_per_location_weather {
        leg.dipml
            .as_ref()
            .is_some_and(|d| d.leg_heavy_rain == Some(true))
            || has_alert
    } else {
        dipml_ctx.rain_tier == RainTier::Heavy || has_alert
    }
}

#[allow(clippy::too_many_arguments)]
fn evaluate_candidate(
    network: &TransitNetwork,
    dipml: &DipmlTraffic,
    dipml_ctx: &DipmlContext,
    id: String,
    legs: Vec<RouteLeg>,
    request: &RouteRequest,
    conditions: &HashSet<ConditionId>,
    hour: f64,
    after_hours: bool,
) -> RouteOption {
    let prefs = &request.preferences;
    let stats = summarize_legs(&legs);
    let mut violations = Vec::new();

    let uses_moto = legs.iter().any(|l| l.mode == TransitMode::OjolMoto);
    let uses_car = legs.iter().any(|l| l.mode == TransitMode::OjolCar);
    let uses_mikro = legs.iter().any(|l| l.mode == TransitMode::Mikrotrans);
    let closed_legs: Vec<&RouteLeg> = legs
        .iter()
        .filter(|l| l.closed_warning == Some(true))
        .collect();

    // 1. Max walking distance
    if stats.total_walk_meters > prefs.max_walk_meters {
        let delta = stats.total_walk_meters - prefs.max_walk_meters;
        let is_soft = delta <= 350 || (delta as f64) <= (prefs.max_walk_meters as f64) * 0.5;
        violations.push(RuleViolation {
            rule: RuleKey::MaxWalk,
            severity: if is_soft {
                RuleSeverity::Soft
            } else {
                RuleSeverity::Hard
            },
            delta_value: Some(delta as u64),
            summary: LocalizedText::new(
                format!(
                    "Walks {}m instead of {}m (+{}m)",
                    stats.total_walk_meters, prefs.max_walk_meters, delta
                ),
                format!(
                    "Jalan {}m, batas {}m (+{}m)",
                    stats.total_walk_meters, prefs.max_walk_meters, delta
                ),
            ),
        });
    }

    // 2. Ojol motorcycle comfort
    if uses_moto && !prefs.allow_ojol_moto {
        violations.push(RuleViolation {
            rule: RuleKey::OjolMoto,
            severity: RuleSeverity::Hard,
            delta_value: None,
            summary: LocalizedText::new(
                "Uses motorcycle ojol (turned off in preferences)",
                "Pakai ojol motor (dimatikan di preferensi)",
            ),
        });
    }

    // 3. Ojol car comfort
    if uses_car && !prefs.allow_ojol_car {
        violations.push(RuleViolation {
            rule: RuleKey::OjolCar,
            severity: RuleSeverity::Hard,
            delta_value: None,
            summary: LocalizedText::new(
                "Uses GoCar / GrabCar (turned off in preferences)",
                "Pakai GoCar / GrabCar (dimatikan di preferensi)",
            ),
        });
    }

    // 4. Budget ceiling (check upper bound honestly)
    if let Some(max_budget) = prefs.max_budget_idr {
        if stats.total_fare_idr[1] > max_budget {
            let delta = stats.total_fare_idr[1] - max_budget;
            let is_soft = delta <= 10_000 || (delta as f64) <= (max_budget as f64) * 0.35;
            violations.push(RuleViolation {
                rule: RuleKey::MaxBudget,
                severity: if is_soft {
                    RuleSeverity::Soft
                } else {
                    RuleSeverity::Hard
                },
                delta_value: Some(delta),
                summary: LocalizedText::new(
                    format!(
                        "Up to {} instead of {} (+{})",
                        format_idr_short(stats.total_fare_idr[1]),
                        format_idr_short(max_budget),
                        format_idr_short(delta)
                    ),
                    format!(
                        "Hingga {}, batas {} (+{})",
                        format_idr_short(stats.total_fare_idr[1]),
                        format_idr_short(max_budget),
                        format_idr_short(delta)
                    ),
                ),
            });
        }
    }

    // 5. Max transfers
    if let Some(max_transfers) = prefs.max_transfers {
        if stats.transfers > max_transfers {
            let delta = stats.transfers - max_transfers;
            let plural = if stats.transfers > 1 { "s" } else { "" };
            violations.push(RuleViolation {
                rule: RuleKey::MaxTransfers,
                severity: if delta == 1 {
                    RuleSeverity::Soft
                } else {
                    RuleSeverity::Hard
                },
                delta_value: Some(delta as u64),
                summary: LocalizedText::new(
                    format!(
                        "{} transfer{plural} instead of {} (+{})",
                        stats.transfers, max_transfers, delta
                    ),
                    format!(
                        "{} transit, batas {} (+{})",
                        stats.transfers, max_transfers, delta
                    ),
                ),
            });
        }
    }

    // 6. Trip condition checks (manual conditions + confirmed live BMKG rain/storm exposure)
    let manual_raining = conditions.contains(&ConditionId::Raining);
    let coarse_live_rain = !dipml_ctx.user_raining
        && !dipml_ctx.has_per_location_weather
        && dipml_ctx.rain_tier != RainTier::None;
    let coarse_live_heavy = !dipml_ctx.user_raining
        && !dipml_ctx.has_per_location_weather
        && dipml_ctx.rain_tier == RainTier::Heavy;
    let live_moto_exposed = !manual_raining
        && legs
            .iter()
            .any(|l| l.mode == TransitMode::OjolMoto && leg_live_wet(l, dipml_ctx));
    let live_moto_storm = !manual_raining
        && legs.iter().any(|l| {
            l.mode == TransitMode::OjolMoto
                && l.dipml.as_ref().is_some_and(|d| d.storm_alert.is_some())
        });
    let live_mikro_exposed = !manual_raining
        && legs
            .iter()
            .any(|l| l.mode == TransitMode::Mikrotrans && leg_live_wet(l, dipml_ctx));
    let live_route_wet =
        !manual_raining && (legs.iter().any(|l| leg_live_wet(l, dipml_ctx)) || coarse_live_rain);
    let live_route_heavy =
        !manual_raining && (legs.iter().any(|l| leg_live_heavy(l, dipml_ctx)) || coarse_live_heavy);

    let live_moto_source = legs
        .iter()
        .filter(|l| l.mode == TransitMode::OjolMoto && leg_live_wet(l, dipml_ctx))
        .filter_map(|l| l.dipml.as_ref().and_then(|d| d.weather_source))
        .max_by_key(|src| match src {
            WeatherSource::UserVote => 2u8,
            WeatherSource::Bmkg => 1,
        });
    let live_mikro_source = legs
        .iter()
        .filter(|l| l.mode == TransitMode::Mikrotrans && leg_live_wet(l, dipml_ctx))
        .filter_map(|l| l.dipml.as_ref().and_then(|d| d.weather_source))
        .max_by_key(|src| match src {
            WeatherSource::UserVote => 2u8,
            WeatherSource::Bmkg => 1,
        });

    if manual_raining {
        if uses_moto {
            violations.push(RuleViolation {
                rule: RuleKey::ConditionConflict,
                severity: RuleSeverity::Hard,
                delta_value: None,
                summary: LocalizedText::new(
                    "Motorcycle ojol exposed to rain",
                    "Ojol motor kehujanan di jalan",
                ),
            });
        } else if uses_mikro {
            violations.push(RuleViolation {
                rule: RuleKey::ConditionConflict,
                severity: RuleSeverity::Soft,
                delta_value: None,
                summary: LocalizedText::new(
                    "Open-air curb wait for Mikrotrans in rain",
                    "Menunggu Mikrotrans di pinggir jalan saat hujan",
                ),
            });
        }
    } else if live_moto_exposed {
        violations.push(RuleViolation {
            rule: RuleKey::ConditionConflict,
            severity: RuleSeverity::Hard,
            delta_value: None,
            summary: if live_moto_storm {
                LocalizedText::new(
                    "Motorcycle ojol passes through an active storm alert",
                    "Ojol motor melewati peringatan badai aktif",
                )
            } else {
                match live_moto_source {
                    Some(WeatherSource::UserVote) => LocalizedText::new(
                        "Motorcycle ojol exposed — Rain (you)",
                        "Ojol motor berisiko kehujanan — Hujan (kamu)",
                    ),
                    _ => LocalizedText::new(
                        "Motorcycle ojol exposed to live BMKG rain on this route",
                        "Ojol motor berisiko kehujanan (BMKG) di rute ini",
                    ),
                }
            },
        });
    } else if live_mikro_exposed {
        violations.push(RuleViolation {
            rule: RuleKey::ConditionConflict,
            severity: RuleSeverity::Soft,
            delta_value: None,
            summary: match live_mikro_source {
                Some(WeatherSource::UserVote) => LocalizedText::new(
                    "Open-air curb wait for Mikrotrans — Rain (you)",
                    "Menunggu Mikrotrans di pinggir jalan — Hujan (kamu)",
                ),
                _ => LocalizedText::new(
                    "Open-air curb wait for Mikrotrans in live rain",
                    "Menunggu Mikrotrans di pinggir jalan saat hujan (BMKG)",
                ),
            },
        });
    }

    if conditions.contains(&ConditionId::HeavyBags) && uses_moto {
        violations.push(RuleViolation {
            rule: RuleKey::ConditionConflict,
            severity: RuleSeverity::Hard,
            delta_value: None,
            summary: LocalizedText::new(
                "Motorcycle ojol is hard with heavy bags",
                "Ojol motor sulit untuk barang bawaan berat",
            ),
        });
    }

    // 7. Operating-hours / late-night service check
    if !closed_legs.is_empty() {
        let closed_names = closed_legs
            .iter()
            .map(|l| {
                l.line_code
                    .as_deref()
                    .or(l.line_name.as_deref())
                    .unwrap_or_else(|| l.mode.as_str())
            })
            .collect::<Vec<_>>()
            .join(", ");
        let time_str = format_hour_wib(hour);
        violations.push(RuleViolation {
            rule: RuleKey::NightService,
            severity: RuleSeverity::Hard,
            delta_value: None,
            summary: LocalizedText::new(
                format!("{closed_names} likely closed at {time_str}"),
                format!("{closed_names} kemungkinan tutup pukul {time_str}"),
            ),
        });
    }

    // Fallback Guarantee Ladder tier
    let tier = match violations.len() {
        0 => RouteTier::BestMatch,
        1 => RouteTier::CloseAlternative,
        _ => RouteTier::Fallback,
    };

    // Personalized ranking score (lower = better)
    let avg_dur = ((stats.total_duration_min[0] + stats.total_duration_min[1]) as f64) / 2.0;
    let avg_fare = ((stats.total_fare_idr[0] + stats.total_fare_idr[1]) as f64) / 2.0;
    let uses_transit = legs.iter().any(|l| l.mode.is_public_transit());
    let is_direct_ojol = !uses_transit && (uses_moto || uses_car);

    let mut score = avg_dur * 1.35
        + avg_fare / 2000.0
        + (stats.total_walk_meters as f64) / 210.0
        + (stats.transfers as f64) * 6.0;

    let has_conditions = !conditions.is_empty();

    // Keep DipJKT transit-first on normal daytime trips with no active conditions;
    // when real-world conditions (rain, hurry, heavy bags, avoid crowds) are active,
    // drop the transit-first bias so condition-optimal options compete fairly.
    if is_direct_ojol && !has_conditions && !after_hours {
        score += 18.0;
    }

    if conditions.contains(&ConditionId::InHurry) {
        score += avg_dur * 1.9 + if uses_mikro { 18.0 } else { 0.0 };
    }
    if manual_raining {
        score += (stats.total_walk_meters as f64) / 70.0
            + if uses_moto { 80.0 } else { 0.0 }
            + if uses_mikro { 18.0 } else { 0.0 }
            + if uses_car { -12.0 } else { 0.0 };
    } else if live_route_wet {
        if live_route_heavy {
            score += (stats.total_walk_meters as f64) / 85.0
                + if live_moto_exposed { 70.0 } else { 0.0 }
                + if live_mikro_exposed { 16.0 } else { 0.0 }
                + if uses_car { -12.0 } else { 0.0 };
        } else {
            score += (stats.total_walk_meters as f64) / 110.0
                + if live_moto_exposed { 55.0 } else { 0.0 }
                + if live_mikro_exposed { 12.0 } else { 0.0 }
                + if uses_car { -10.0 } else { 0.0 };
        }
    }
    if conditions.contains(&ConditionId::HeavyBags) {
        score += (stats.total_walk_meters as f64) / 60.0
            + (stats.transfers as f64) * 18.0
            + if uses_moto { 75.0 } else { 0.0 }
            + if uses_car { -14.0 } else { 0.0 };
    }
    if conditions.contains(&ConditionId::AvoidCrowds) {
        let touches_crowded = legs.iter().any(|l| {
            network.crowded_hub_ids.iter().any(|hid| {
                network
                    .stop(hid)
                    .is_some_and(|st| l.from_name == st.name || l.to_name == st.name)
            })
        });
        score += if touches_crowded { 38.0 } else { 0.0 }
            + (stats.transfers as f64) * 14.0
            + if uses_mikro { 12.0 } else { 0.0 }
            + if is_direct_ojol { -8.0 } else { 0.0 };
    }
    if after_hours && closed_legs.is_empty() {
        score -= 20.0;
    }

    // Keep saved preference violations honest in `violations`/`tier`, but soften their
    // ranking penalty sharply when active trip conditions are toggled so immediate
    // conditions (rain, hurry, heavy bags, crowds) strictly win over saved preferences.
    let pref_penalty_scale = if has_conditions {
        PREF_PENALTY_SCALE_WITH_CONDITIONS
    } else {
        1.0
    };
    for v in &violations {
        match v.rule {
            RuleKey::NightService => score += 140.0,
            RuleKey::ConditionConflict => continue,
            RuleKey::OjolMoto | RuleKey::OjolCar => score += 95.0 * pref_penalty_scale,
            _ if v.severity == RuleSeverity::Hard => score += 45.0 * pref_penalty_scale,
            _ => score += 18.0 * pref_penalty_scale,
        }
    }

    let summary_note = if !closed_legs.is_empty() {
        let t = format_hour_wib(hour);
        Some(LocalizedText::new(
            format!("Outside typical hours ({t} WIB). Prefer 24h TransJakarta or ride-hailing."),
            format!(
                "Di luar jam operasional biasa ({t} WIB). Utamakan TransJakarta 24 jam atau ojol."
            ),
        ))
    } else if after_hours
        && legs.iter().any(|l| {
            l.line_id
                .as_deref()
                .and_then(|id| network.line(id))
                .is_some_and(|line| line.operating_hours.is_24h == Some(true))
        })
    {
        Some(LocalizedText::new(
            "Uses 24-hour night TransJakarta (AMARI) — expect 20–30 min gaps between buses.",
            "Memakai koridor malam TransJakarta (AMARI) 24 jam — jarak antar bus sekitar 20–30 menit.",
        ))
    } else if stats.jaklingko_capped {
        Some(LocalizedText::new(
            "Up to Rp10k transit cap with JakLingko card/app (TJ + MRT/LRT).",
            "Tarif transum maks Rp10rb dengan kartu/aplikasi JakLingko (TJ + MRT/LRT).",
        ))
    } else if conditions.contains(&ConditionId::AvoidCrowds) {
        Some(LocalizedText::new(
            "Ranked to soften known peak hubs (v1 has no live crowd sensors).",
            "Diurutkan untuk menghindari simpul padat umum (v1 belum punya sensor keramaian langsung).",
        ))
    } else if uses_mikro && !conditions.contains(&ConditionId::Raining) {
        Some(LocalizedText::new(
            "Includes a one-way Mikrotrans loop — hail from the marked curb; waits vary more than rail.",
            "Melewati loop Mikrotrans satu arah — setop dari sisi jalan yang ditandai; waktu tunggu lebih bervariasi.",
        ))
    } else {
        None
    };

    let dipml_res = dipml.summarize_route_dipml(
        &legs,
        dipml_ctx,
        Some(request.origin.coord),
        Some(request.destination.coord),
    );
    score += dipml_res.score_penalty;

    RouteOption {
        id,
        tier,
        legs,
        total_duration_min: stats.total_duration_min,
        total_fare_idr: stats.total_fare_idr,
        total_walk_meters: stats.total_walk_meters,
        transfers: stats.transfers,
        violations,
        tags: Vec::new(),
        score: (score * 10.0).round() / 10.0,
        summary_note,
        dipml: Some(dipml_res.summary),
    }
}

fn build_conflict_notes(
    prefs: &Preferences,
    conditions: &HashSet<ConditionId>,
) -> Vec<LocalizedText> {
    let mut notes = Vec::new();

    if conditions.contains(&ConditionId::Raining)
        && conditions.contains(&ConditionId::InHurry)
        && !prefs.allow_ojol_car
    {
        notes.push(LocalizedText::new(
            "Rain + In a hurry conflict: motorcycle ojol is discouraged in rain and cars are turned off, so covered rail/BRT leads with fallback time trade-offs noted.",
            "Konflik Hujan + Buru-buru: ojol motor dihindari saat hujan dan mobil dimatikan, jadi kereta/BRT tertutup diprioritaskan dengan selisih waktu tertulis jelas.",
        ));
    }

    if conditions.contains(&ConditionId::HeavyBags)
        && !prefs.allow_ojol_car
        && prefs.max_walk_meters <= 500
    {
        notes.push(LocalizedText::new(
            "Heavy bags + short walk without car access limits options; DipJKT shows low-transfer transit plus any car fallback with its preference label.",
            "Barang berat + batas jalan pendek tanpa opsi mobil membatasi rute; DipJKT menampilkan transit minim pindah serta alternatif mobil berlabel jelas.",
        ));
    }

    notes
}

fn assign_tags(routes: &mut [RouteOption]) {
    if routes.is_empty() {
        return;
    }

    let open_indices: Vec<usize> = routes
        .iter()
        .enumerate()
        .filter(|(_, r)| !r.violations.iter().any(|v| v.rule == RuleKey::NightService))
        .map(|(i, _)| i)
        .collect();

    let pool: Vec<usize> = if !open_indices.is_empty() {
        open_indices
    } else {
        (0..routes.len()).collect()
    };

    let pick_best = |cmp: fn(&RouteOption, &RouteOption) -> Ordering| -> Option<usize> {
        pool.iter()
            .copied()
            .min_by(|&a, &b| cmp(&routes[a], &routes[b]))
    };

    let fastest = pick_best(|a, b| {
        (a.total_duration_min[0] + a.total_duration_min[1])
            .cmp(&(b.total_duration_min[0] + b.total_duration_min[1]))
    });
    let cheapest = pick_best(|a, b| {
        (a.total_fare_idr[0] + a.total_fare_idr[1])
            .cmp(&(b.total_fare_idr[0] + b.total_fare_idr[1]))
            .then_with(|| a.total_duration_min[0].cmp(&b.total_duration_min[0]))
    });
    let least_walk = pick_best(|a, b| {
        a.total_walk_meters
            .cmp(&b.total_walk_meters)
            .then_with(|| a.score.total_cmp(&b.score))
    });
    let fewest_transfers = pick_best(|a, b| {
        a.transfers
            .cmp(&b.transfers)
            .then_with(|| a.score.total_cmp(&b.score))
    });

    for (idx_opt, tag) in [
        (fastest, RouteTag::Fastest),
        (cheapest, RouteTag::Cheapest),
        (least_walk, RouteTag::LeastWalk),
        (fewest_transfers, RouteTag::FewestTransfers),
    ] {
        if let Some(idx) = idx_opt {
            if !routes[idx].tags.contains(&tag) {
                routes[idx].tags.push(tag);
            }
        }
    }
}

fn tier_order(tier: RouteTier) -> u8 {
    match tier {
        RouteTier::BestMatch => 0,
        RouteTier::CloseAlternative => 1,
        RouteTier::Fallback => 2,
    }
}

fn is_closed_route(r: &RouteOption) -> u8 {
    u8::from(r.violations.iter().any(|v| v.rule == RuleKey::NightService))
}

fn condition_conflict_level(r: &RouteOption) -> u8 {
    let mut level = 0u8;
    for v in &r.violations {
        if v.rule != RuleKey::ConditionConflict {
            continue;
        }
        if v.severity == RuleSeverity::Hard {
            return 2;
        }
        level = 1;
    }
    level
}

fn sort_routes(routes: &mut [RouteOption], has_conditions: bool) {
    routes.sort_by(|a, b| {
        if has_conditions {
            is_closed_route(a)
                .cmp(&is_closed_route(b))
                .then_with(|| condition_conflict_level(a).cmp(&condition_conflict_level(b)))
                .then_with(|| a.score.total_cmp(&b.score))
                .then_with(|| tier_order(a.tier).cmp(&tier_order(b.tier)))
        } else {
            tier_order(a.tier)
                .cmp(&tier_order(b.tier))
                .then_with(|| a.score.total_cmp(&b.score))
        }
    });
}

/// Main personalized multimodal routing entrypoint backed by a prebuilt graph + DipML traffic dataset.
pub fn route_trip_with_dipml(
    network: &TransitNetwork,
    graph: &RoutingGraph,
    dipml: &DipmlTraffic,
    request: &RouteRequest,
) -> Result<RouteResponse, RouteValidationError> {
    route_trip_with_dipml_and_kecamatan(
        network,
        graph,
        dipml,
        &Arc::new(KecamatanData::empty()),
        request,
    )
}

/// Personalized multimodal routing entrypoint with Core DKI kecamatan lookup for exact per-kecamatan weather & alerts.
pub fn route_trip_with_dipml_and_kecamatan(
    network: &TransitNetwork,
    graph: &RoutingGraph,
    dipml: &DipmlTraffic,
    kecamatan: &Arc<KecamatanData>,
    request: &RouteRequest,
) -> Result<RouteResponse, RouteValidationError> {
    if !is_finite_coord(request.origin.coord) {
        return Err(RouteValidationError::InvalidCoordinate("origin"));
    }
    if !is_finite_coord(request.destination.coord) {
        return Err(RouteValidationError::InvalidCoordinate("destination"));
    }
    if !is_coord_in_jakarta_bounds(request.origin.coord) {
        return Err(RouteValidationError::OutOfJakarta("origin"));
    }
    if !is_coord_in_jakarta_bounds(request.destination.coord) {
        return Err(RouteValidationError::OutOfJakarta("destination"));
    }

    let _ = effective_hour(request.departure_hour)?;
    let conditions: HashSet<ConditionId> = request.conditions.iter().copied().collect();
    let dipml_ctx = build_dipml_context_with_kecamatan(request, &conditions, Arc::clone(kecamatan));
    let hour = dipml_ctx.hour;
    let after_hours = is_after_hours_jakarta(hour);
    let mut conflict_notes = build_conflict_notes(&request.preferences, &conditions);

    let straight_dist = round_meters_u32(haversine_meters(
        request.origin.coord,
        request.destination.coord,
    ));

    // Trivial same-spot trip fallback
    if straight_dist < 120 {
        let walk_dipml = dipml.evaluate_leg_dipml(
            TransitMode::Walk,
            None,
            &[request.origin.coord, request.destination.coord],
            None,
            &dipml_ctx,
            0,
            1,
            0,
            0,
        );
        let walk_leg = RouteLeg {
            id: "direct-short-l0".to_string(),
            mode: TransitMode::Walk,
            line_id: None,
            line_code: None,
            line_name: None,
            color: mode_color(TransitMode::Walk).to_string(),
            from_name: request.origin.label.clone(),
            to_name: request.destination.label.clone(),
            stop_count: None,
            distance_meters: straight_dist,
            duration_min: [0, 1],
            wait_min: None,
            fare_idr: [0, 0],
            geometry: vec![request.origin.coord, request.destination.coord],
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: None,
            dipml: Some(walk_dipml.dipml),
        };
        let mut option = evaluate_candidate(
            network,
            dipml,
            &dipml_ctx,
            "route-same-spot".to_string(),
            vec![walk_leg],
            request,
            &conditions,
            hour,
            after_hours,
        );
        assign_tags(std::slice::from_mut(&mut option));
        return Ok(RouteResponse {
            request: request.clone(),
            routes: vec![option],
            conflict_notes,
            is_after_hours: after_hours,
            generated_at: now_iso_utc(),
            engine: ENGINE_ID.to_string(),
        });
    }

    let mut candidate_legs: Vec<(String, Vec<RouteLeg>)> = Vec::new();
    let raining = conditions.contains(&ConditionId::Raining);
    let heavy_bags = conditions.contains(&ConditionId::HeavyBags);

    // Family A: Direct walk (if under 2.8km)
    if straight_dist <= 2800 {
        let seg_rain = if raining {
            RainTier::Heavy
        } else {
            resolve_leg_rain_tier(
                &[request.origin.coord, request.destination.coord],
                &dipml_ctx,
            )
        };
        let walk_dur = estimate_walk_minutes(
            straight_dist as f64,
            WalkOptions {
                heavy_bags,
                raining: seg_rain != RainTier::None,
                heavy_rain: seg_rain == RainTier::Heavy,
            },
        );
        let walk_dipml = dipml.evaluate_leg_dipml(
            TransitMode::Walk,
            None,
            &[request.origin.coord, request.destination.coord],
            None,
            &dipml_ctx,
            walk_dur[0],
            walk_dur[1],
            0,
            0,
        );
        candidate_legs.push((
            "walk-direct".to_string(),
            vec![RouteLeg {
                id: "walk-direct-l0".to_string(),
                mode: TransitMode::Walk,
                line_id: None,
                line_code: None,
                line_name: None,
                color: mode_color(TransitMode::Walk).to_string(),
                from_name: request.origin.label.clone(),
                to_name: request.destination.label.clone(),
                stop_count: None,
                distance_meters: round_meters_u32((straight_dist as f64) * 1.18),
                duration_min: walk_dur,
                wait_min: None,
                fare_idr: [0, 0],
                geometry: vec![request.origin.coord, request.destination.coord],
                is_hail_anywhere: None,
                direction_hint: None,
                low_confidence_wait: None,
                closed_warning: None,
                deep_link: None,
                dipml: Some(walk_dipml.dipml),
            }],
        ));
    }

    // Family B: Direct Gojek/Grab options
    let moto_direct = build_ojol_estimate_with_dipml(
        dipml,
        &dipml_ctx,
        AccessKind::OjolMoto,
        straight_dist as f64,
        request.origin.coord,
        request.destination.coord,
        &conditions,
        after_hours,
    );
    candidate_legs.push((
        "ojol-moto-direct".to_string(),
        vec![RouteLeg {
            id: "ojol-moto-direct-l0".to_string(),
            mode: TransitMode::OjolMoto,
            line_id: None,
            line_code: Some("GoRide / GrabBike".to_string()),
            line_name: Some("Direct motorcycle ride-hail".to_string()),
            color: mode_color(TransitMode::OjolMoto).to_string(),
            from_name: request.origin.label.clone(),
            to_name: request.destination.label.clone(),
            stop_count: None,
            distance_meters: moto_direct.distance_meters,
            duration_min: moto_direct.duration_min,
            wait_min: None,
            fare_idr: moto_direct.fare_idr,
            geometry: vec![request.origin.coord, request.destination.coord],
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: Some(build_ojol_deep_links(
                request.origin.coord,
                &request.origin.label,
                request.destination.coord,
                &request.destination.label,
                false,
            )),
            dipml: Some(moto_direct.dipml),
        }],
    ));

    let car_direct = build_ojol_estimate_with_dipml(
        dipml,
        &dipml_ctx,
        AccessKind::OjolCar,
        straight_dist as f64,
        request.origin.coord,
        request.destination.coord,
        &conditions,
        after_hours,
    );
    candidate_legs.push((
        "ojol-car-direct".to_string(),
        vec![RouteLeg {
            id: "ojol-car-direct-l0".to_string(),
            mode: TransitMode::OjolCar,
            line_id: None,
            line_code: Some("GoCar / GrabCar".to_string()),
            line_name: Some("Direct car ride-hail".to_string()),
            color: mode_color(TransitMode::OjolCar).to_string(),
            from_name: request.origin.label.clone(),
            to_name: request.destination.label.clone(),
            stop_count: None,
            distance_meters: car_direct.distance_meters,
            duration_min: car_direct.duration_min,
            wait_min: None,
            fare_idr: car_direct.fare_idr,
            geometry: vec![request.origin.coord, request.destination.coord],
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: Some(build_ojol_deep_links(
                request.origin.coord,
                &request.origin.label,
                request.destination.coord,
                &request.destination.label,
                true,
            )),
            dipml: Some(car_direct.dipml),
        }],
    ));

    // Precompute line-level flood penalty map once when active flood zones are present.
    let mut line_flood_penalty: HashMap<usize, f64> = HashMap::new();
    if !dipml_ctx.flood_zones.is_empty() {
        for (line_idx, line) in network.lines().iter().enumerate() {
            let pen = dipml.line_max_flood_penalty(line, &dipml_ctx);
            if pen > 0.0 {
                line_flood_penalty.insert(line_idx, pen);
            }
        }
    }

    // Family C: Multimodal transit graph search across access combinations
    let walk_origin = build_access_options(
        network,
        graph,
        dipml,
        &dipml_ctx,
        request.origin.coord,
        AccessKind::Walk,
        &conditions,
        after_hours,
        false,
    );
    let walk_dest = build_access_options(
        network,
        graph,
        dipml,
        &dipml_ctx,
        request.destination.coord,
        AccessKind::Walk,
        &conditions,
        after_hours,
        true,
    );
    let moto_origin = build_access_options(
        network,
        graph,
        dipml,
        &dipml_ctx,
        request.origin.coord,
        AccessKind::OjolMoto,
        &conditions,
        after_hours,
        false,
    );
    let moto_dest = build_access_options(
        network,
        graph,
        dipml,
        &dipml_ctx,
        request.destination.coord,
        AccessKind::OjolMoto,
        &conditions,
        after_hours,
        true,
    );
    let car_origin = build_access_options(
        network,
        graph,
        dipml,
        &dipml_ctx,
        request.origin.coord,
        AccessKind::OjolCar,
        &conditions,
        after_hours,
        false,
    );
    let car_dest = build_access_options(
        network,
        graph,
        dipml,
        &dipml_ctx,
        request.destination.coord,
        AccessKind::OjolCar,
        &conditions,
        after_hours,
        true,
    );

    let mut access_combos: Vec<(&str, &[AccessOption], &[AccessOption])> = vec![
        ("w-w", &walk_origin, &walk_dest),
        ("m-w", &moto_origin, &walk_dest),
        ("w-m", &walk_origin, &moto_dest),
        ("c-w", &car_origin, &walk_dest),
        ("w-c", &walk_origin, &car_dest),
    ];

    let nearest_origin_dist = walk_origin
        .first()
        .map(|o| o.distance_meters)
        .unwrap_or(9999);
    let nearest_dest_dist = walk_dest.first().map(|o| o.distance_meters).unwrap_or(9999);
    if nearest_origin_dist > 600 && nearest_dest_dist > 600 {
        access_combos.push(("m-m", &moto_origin, &moto_dest));
        access_combos.push(("c-c", &car_origin, &car_dest));
    }

    for (label, origins, dests) in access_combos {
        if origins.is_empty() || dests.is_empty() {
            continue;
        }
        let use_all = label == "w-w";
        for profile in SEARCH_PROFILES {
            if !use_all
                && !matches!(
                    profile.id,
                    "balanced" | "fastest" | "cheapest" | "night-safe"
                )
            {
                continue;
            }
            let Some(found) = search_graph(
                network,
                graph,
                dipml,
                &dipml_ctx,
                &line_flood_penalty,
                origins,
                dests,
                profile,
                &conditions,
                hour,
                after_hours,
            ) else {
                continue;
            };
            let key = format!("{label}-{}", profile.id);
            let legs = materialize_legs(
                network,
                dipml,
                &dipml_ctx,
                &found,
                request,
                &conditions,
                hour,
                after_hours,
                &key,
            );
            if legs.iter().any(|l| l.mode.is_public_transit()) {
                candidate_legs.push((key, legs));
            }
        }
    }

    // Evaluate & deduplicate by ride/line signature (keeping lower score)
    let mut dedup: HashMap<String, RouteOption> = HashMap::new();
    let mut sig_order: Vec<String> = Vec::new();
    for (key, legs) in candidate_legs {
        let sig = signature_of_legs(&legs);
        let evaluated = evaluate_candidate(
            network,
            dipml,
            &dipml_ctx,
            format!("route-{key}"),
            legs,
            request,
            &conditions,
            hour,
            after_hours,
        );
        match dedup.get_mut(&sig) {
            Some(existing) => {
                if evaluated.score < existing.score {
                    *existing = evaluated;
                }
            }
            None => {
                sig_order.push(sig.clone());
                dedup.insert(sig, evaluated);
            }
        }
    }

    let has_conditions = !conditions.is_empty();
    let mut all_routes: Vec<RouteOption> = sig_order
        .into_iter()
        .filter_map(|sig| dedup.remove(&sig))
        .collect();
    let has_live_rain_exposure = !has_conditions
        && all_routes.iter().any(|r| {
            r.violations
                .iter()
                .any(|v| v.rule == RuleKey::ConditionConflict)
        });
    let prioritize_conditions = has_conditions || has_live_rain_exposure;
    if !conditions.contains(&ConditionId::Raining)
        && !request.preferences.allow_ojol_car
        && all_routes.iter().any(|r| {
            r.violations
                .iter()
                .any(|v| v.rule == RuleKey::ConditionConflict && v.severity == RuleSeverity::Hard)
                && r.legs.iter().any(|l| l.mode == TransitMode::OjolMoto)
        })
    {
        conflict_notes.push(LocalizedText::new(
            "Rain or storm alert affects motorcycle routes and cars are turned off, so covered transit leads with trade-offs noted.",
            "Hujan atau peringatan badai mengenai rute ojol motor sementara mobil dimatikan, jadi transit tertutup diprioritaskan dengan selisih tertulis jelas.",
        ));
    }
    sort_routes(&mut all_routes, prioritize_conditions);

    // Select diverse top routes up to MAX_RETURNED_ROUTES
    let mut selected: Vec<RouteOption> = Vec::new();
    let push_unique = |list: &mut Vec<RouteOption>, candidate: &RouteOption| {
        if !list.iter().any(|s| s.id == candidate.id) {
            list.push(candidate.clone());
        }
    };

    if prioritize_conditions {
        // Condition-first: always preserve the top 5 condition-ranked routes even if they bend saved preferences.
        for r in all_routes.iter().take(5) {
            push_unique(&mut selected, r);
        }
        if conditions.contains(&ConditionId::Raining)
            || conditions.contains(&ConditionId::HeavyBags)
            || has_live_rain_exposure
        {
            if let Some(direct_car) = all_routes.iter().find(|r| r.id == "route-ojol-car-direct") {
                push_unique(&mut selected, direct_car);
            }
        }
    } else {
        for r in all_routes
            .iter()
            .filter(|x| x.tier == RouteTier::BestMatch)
            .take(5)
        {
            push_unique(&mut selected, r);
        }
    }

    if let Some(pure_transit) = all_routes.iter().find(|r| {
        r.legs.iter().any(|l| l.mode.is_public_transit())
            && !r
                .legs
                .iter()
                .any(|l| matches!(l.mode, TransitMode::OjolMoto | TransitMode::OjolCar))
    }) {
        push_unique(&mut selected, pure_transit);
    }

    if let Some(hybrid_ojol) = all_routes.iter().find(|r| {
        r.legs
            .iter()
            .any(|l| matches!(l.mode, TransitMode::OjolMoto | TransitMode::OjolCar))
            && r.legs.iter().any(|l| l.mode.is_public_transit())
    }) {
        push_unique(&mut selected, hybrid_ojol);
    }

    for r in &all_routes {
        if selected.len() >= MAX_RETURNED_ROUTES {
            break;
        }
        push_unique(&mut selected, r);
    }

    sort_routes(&mut selected, prioritize_conditions);
    assign_tags(&mut selected);

    Ok(RouteResponse {
        request: request.clone(),
        routes: selected,
        conflict_notes,
        is_after_hours: after_hours,
        generated_at: now_iso_utc(),
        engine: ENGINE_ID.to_string(),
    })
}

/// Backwards-compatible wrapper using a neutral DipML dataset (for synthetic unit tests).
pub fn route_trip_with_graph(
    network: &TransitNetwork,
    graph: &RoutingGraph,
    request: &RouteRequest,
) -> Result<RouteResponse, RouteValidationError> {
    route_trip_with_dipml(network, graph, &DipmlTraffic::neutral(), request)
}

/// Convenience entrypoint building the static graph on the fly (useful for tests/CLI).
/// Servers should prefer `RoutingGraph::build` once at startup + `route_trip_with_graph`.
pub fn route_trip(
    network: &TransitNetwork,
    request: &RouteRequest,
) -> Result<RouteResponse, RouteValidationError> {
    let graph = RoutingGraph::build(network);
    route_trip_with_graph(network, &graph, request)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{OperatingHours, RouteEndpoint, Stop, TransitNetworkPayload};

    fn test_network() -> TransitNetwork {
        let stops = vec![
            Stop {
                id: "mik-a".to_string(),
                name: "Kemang Raya".to_string(),
                mode: TransitMode::Mikrotrans,
                coord: [106.8148, -6.2610],
                district: "South Jakarta".to_string(),
                line_ids: vec!["jak-31".to_string()],
                is_interchange: None,
            },
            Stop {
                id: "mik-b".to_string(),
                name: "Blok M Mikrotrans".to_string(),
                mode: TransitMode::Mikrotrans,
                coord: [106.7998, -6.2440],
                district: "South Jakarta".to_string(),
                line_ids: vec!["jak-31".to_string()],
                is_interchange: Some(true),
            },
            Stop {
                id: "tj-blok-m".to_string(),
                name: "Halte Blok M".to_string(),
                mode: TransitMode::Tj,
                coord: [106.7995, -6.2435],
                district: "South Jakarta".to_string(),
                line_ids: vec!["tj-1".to_string()],
                is_interchange: Some(true),
            },
            Stop {
                id: "tj-hi".to_string(),
                name: "Halte Bundaran HI".to_string(),
                mode: TransitMode::Tj,
                coord: [106.8231, -6.1916],
                district: "Central Jakarta".to_string(),
                line_ids: vec!["tj-1".to_string()],
                is_interchange: Some(true),
            },
            Stop {
                id: "mrt-blok-m".to_string(),
                name: "Blok M BCA".to_string(),
                mode: TransitMode::Mrt,
                coord: [106.7981, -6.2445],
                district: "South Jakarta".to_string(),
                line_ids: vec!["mrt-ns".to_string()],
                is_interchange: Some(true),
            },
            Stop {
                id: "mrt-hi".to_string(),
                name: "Bundaran HI".to_string(),
                mode: TransitMode::Mrt,
                coord: [106.8230, -6.1919],
                district: "Central Jakarta".to_string(),
                line_ids: vec!["mrt-ns".to_string()],
                is_interchange: Some(true),
            },
        ];

        let lines = vec![
            TransitLine {
                id: "jak-31".to_string(),
                code: "JAK 31".to_string(),
                name: "Mikrotrans Kemang Loop".to_string(),
                mode: TransitMode::Mikrotrans,
                color: "#D97706".to_string(),
                is_loop: Some(true),
                one_way: Some(true),
                operating_hours: OperatingHours {
                    open: 5.0,
                    close: 22.0,
                    is_24h: None,
                },
                headway_min: [10, 24],
                base_fare_idr: 0,
                fare_per_km_idr: None,
                paths: vec![vec![
                    [106.7998, -6.2440],
                    [106.8148, -6.2610],
                    [106.8214, -6.2618],
                    [106.7998, -6.2440],
                ]],
                stop_ids: vec!["mik-b".to_string(), "mik-a".to_string()],
                direction_note: Some(LocalizedText::new("One-way clockwise.", "Satu arah.")),
                tier: Some("mikrotrans".to_string()),
                source: Some("osm-curated".to_string()),
            },
            TransitLine {
                id: "tj-1".to_string(),
                code: "TJ 1".to_string(),
                name: "TransJakarta Cor. 1".to_string(),
                mode: TransitMode::Tj,
                color: "#0B63B6".to_string(),
                is_loop: None,
                one_way: None,
                operating_hours: OperatingHours {
                    open: 0.0,
                    close: 24.0,
                    is_24h: Some(true),
                },
                headway_min: [4, 10],
                base_fare_idr: 3500,
                fare_per_km_idr: None,
                paths: vec![vec![[106.7995, -6.2435], [106.8231, -6.1916]]],
                stop_ids: vec!["tj-blok-m".to_string(), "tj-hi".to_string()],
                direction_note: None,
                tier: Some("brt".to_string()),
                source: Some("tj-gtfs".to_string()),
            },
            TransitLine {
                id: "mrt-ns".to_string(),
                code: "MRT".to_string(),
                name: "MRT North-South".to_string(),
                mode: TransitMode::Mrt,
                color: "#1D2530".to_string(),
                is_loop: None,
                one_way: None,
                operating_hours: OperatingHours {
                    open: 5.0,
                    close: 24.0,
                    is_24h: None,
                },
                headway_min: [5, 10],
                base_fare_idr: 3000,
                fare_per_km_idr: Some(750.0),
                paths: vec![vec![[106.7981, -6.2445], [106.8230, -6.1919]]],
                stop_ids: vec!["mrt-blok-m".to_string(), "mrt-hi".to_string()],
                direction_note: None,
                tier: Some("rail".to_string()),
                source: Some("osm-curated".to_string()),
            },
        ];

        TransitNetwork::from_payload(TransitNetworkPayload {
            version: "1.0.0".to_string(),
            updated_at: "2026-12-28".to_string(),
            lines,
            stops,
            crowded_hub_ids: vec!["tj-blok-m".to_string()],
        })
    }

    fn base_req(conditions: Vec<ConditionId>, prefs: Preferences, hour: f64) -> RouteRequest {
        RouteRequest {
            origin: RouteEndpoint {
                label: "Kemang".to_string(),
                coord: [106.8146, -6.2607],
                place_id: None,
                is_pin_drop: None,
            },
            destination: RouteEndpoint {
                label: "Grand Indonesia".to_string(),
                coord: [106.8208, -6.1950],
                place_id: None,
                is_pin_drop: None,
            },
            preferences: prefs,
            conditions,
            day_of_week: None,
            departure_hour: Some(hour),
            use_live_context: None,
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: None,
            regions: None,
            kecamatan_weather: None,
            weather_overrides: None,
            alerts: None,
        }
    }

    #[test]
    fn rejects_out_of_jakarta_and_nan_coords() {
        let net = test_network();
        let mut req = base_req(vec![], DEFAULT_PREFERENCES, 10.0);
        req.destination.coord = [107.6191, -6.9175]; // Bandung
        assert!(matches!(
            route_trip(&net, &req),
            Err(RouteValidationError::OutOfJakarta("destination"))
        ));

        req.origin.coord = [f64::NAN, -6.2];
        assert!(matches!(
            route_trip(&net, &req),
            Err(RouteValidationError::InvalidCoordinate("origin"))
        ));
    }

    #[test]
    fn raining_in_hurry_without_car_emits_conflict_note() {
        let net = test_network();
        let mut prefs = DEFAULT_PREFERENCES;
        prefs.allow_ojol_car = false;
        let req = base_req(
            vec![ConditionId::Raining, ConditionId::InHurry],
            prefs,
            14.0,
        );
        let resp = route_trip(&net, &req).expect("route ok");
        assert_eq!(resp.engine, "rust-axum-v1");
        assert!(!resp.routes.is_empty());
        assert!(resp
            .conflict_notes
            .iter()
            .any(|n| n.en.contains("Rain + In a hurry")));
    }

    #[test]
    fn after_hours_marks_closed_lines_and_keeps_24h_tj_open() {
        let net = test_network();
        let req = base_req(vec![], DEFAULT_PREFERENCES, 2.0);
        let resp = route_trip(&net, &req).expect("after-hours route ok");
        assert!(resp.is_after_hours);
        assert!(
            resp.conflict_notes.is_empty(),
            "late-night schedule must not appear inside conflict_notes: {:?}",
            resp.conflict_notes
        );
        assert!(resp.routes.iter().any(|r| {
            r.legs
                .iter()
                .any(|l| l.line_id.as_deref() == Some("tj-1") && l.closed_warning.is_none())
        }));
    }

    #[test]
    fn max_budget_50k_flags_over_budget_fare_and_never_best_match() {
        let net = test_network();
        let req = RouteRequest {
            origin: RouteEndpoint {
                label: "Ciganjur".to_string(),
                coord: [106.8050, -6.3450],
                place_id: None,
                is_pin_drop: Some(true),
            },
            destination: RouteEndpoint {
                label: "Pondok Indah Mall".to_string(),
                coord: [106.7839, -6.2655],
                place_id: None,
                is_pin_drop: None,
            },
            preferences: Preferences {
                max_walk_meters: 1000,
                allow_ojol_moto: true,
                allow_ojol_car: true,
                max_budget_idr: Some(50_000),
                max_transfers: Some(2),
            },
            conditions: vec![],
            day_of_week: None,
            departure_hour: Some(23.5),
            use_live_context: None,
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: None,
            regions: None,
            kecamatan_weather: None,
            weather_overrides: None,
            alerts: None,
        };
        let resp = route_trip(&net, &req).expect("ciganjur route ok");
        assert!(resp.is_after_hours);
        assert!(resp.conflict_notes.is_empty());

        let over_budget: Vec<&RouteOption> = resp
            .routes
            .iter()
            .filter(|r| r.total_fare_idr[1] > 50_000)
            .collect();
        assert!(
            !over_budget.is_empty(),
            "expected at least one route with upper fare > Rp50k"
        );
        for route in over_budget {
            assert_ne!(
                route.tier,
                RouteTier::BestMatch,
                "over-budget route {} must never be best_match",
                route.id
            );
            assert!(
                route
                    .violations
                    .iter()
                    .any(|v| v.rule == RuleKey::MaxBudget),
                "over-budget route {} (Rp{}) missing maxBudget violation",
                route.id,
                route.total_fare_idr[1]
            );
        }
    }

    #[test]
    fn strict_rules_never_return_empty_routes() {
        let net = test_network();
        let strict = Preferences {
            max_walk_meters: 250,
            allow_ojol_moto: false,
            allow_ojol_car: false,
            max_budget_idr: Some(10_000),
            max_transfers: Some(0),
        };
        let req = base_req(vec![], strict, 10.0);
        let resp = route_trip(&net, &req).expect("strict route ok");
        assert!(!resp.routes.is_empty());
        assert!(resp.routes.iter().all(|r| {
            matches!(r.tier, RouteTier::CloseAlternative | RouteTier::Fallback)
                || r.violations.is_empty()
        }));
    }

    #[test]
    fn same_spot_returns_single_walk_leg() {
        let net = test_network();
        let mut req = base_req(vec![], DEFAULT_PREFERENCES, 12.0);
        req.destination = req.origin.clone();
        let resp = route_trip(&net, &req).expect("same spot ok");
        assert_eq!(resp.routes.len(), 1);
        assert_eq!(resp.routes[0].id, "route-same-spot");
        assert_eq!(resp.routes[0].total_duration_min, [1, 1]);
    }

    #[test]
    fn jakarta_hour_and_iso_utc_format() {
        let h = current_jakarta_hour();
        assert!(h < 24);
        let hf = current_jakarta_hour_fractional();
        assert!((0.0..24.0).contains(&hf));
        assert_eq!(format_hour_wib(5.75), "05:45");
        assert_eq!(
            format_hour_wib(effective_hour(Some(-22.0)).unwrap()),
            "02:00"
        );
        assert!(is_after_hours_jakarta(effective_hour(Some(-22.0)).unwrap()));
        let iso = now_iso_utc();
        assert!(iso.ends_with('Z') && iso.contains('T'), "bad iso: {iso}");
        assert_eq!(civil_from_days(0), (1970, 1, 1));
    }

    #[test]
    fn canonical_json_loads_and_routes_all_quick_trips() {
        use std::time::Instant;

        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let load_start = Instant::now();
        let net = TransitNetwork::load_from_dir(&data_dir).expect("load canonical network");
        let places =
            crate::data::PlacesData::load_from_dir(&data_dir).expect("load canonical places");
        let load_ms = load_start.elapsed().as_secs_f64() * 1000.0;

        let build_start = Instant::now();
        let graph = RoutingGraph::build(&net);
        let build_ms = build_start.elapsed().as_secs_f64() * 1000.0;

        assert_eq!(net.lines().len(), 202);
        assert_eq!(net.stops().len(), 6807);
        assert_eq!(net.crowded_hub_ids.len(), 5);
        assert_eq!(places.places().len(), 56);
        assert_eq!(places.quick_trips().len(), 4);

        let count_tier = |t: &str| {
            net.lines()
                .iter()
                .filter(|l| l.tier.as_deref() == Some(t))
                .count()
        };
        assert_eq!(count_tier("rail"), 9);
        assert_eq!(count_tier("brt"), 14);
        assert_eq!(count_tier("cross"), 17);
        assert_eq!(count_tier("feeder"), 64);
        assert_eq!(count_tier("mikrotrans"), 98);

        eprintln!(
            "BENCH full-city: load+validate={load_ms:.1}ms, RoutingGraph::build={build_ms:.1}ms, ojol_hubs={}",
            graph.ojol_hub_indices.len()
        );

        for qt in places.quick_trips() {
            let req = RouteRequest {
                origin: qt.origin.clone(),
                destination: qt.destination.clone(),
                preferences: DEFAULT_PREFERENCES,
                conditions: vec![],
                day_of_week: None,
                departure_hour: Some(10.0),
                use_live_context: None,
                live_rain: None,
                live_heavy_rain: None,
                flood_zones: None,
                regions: None,
                kecamatan_weather: None,
                weather_overrides: None,
                alerts: None,
            };
            let t0 = Instant::now();
            let resp = route_trip_with_graph(&net, &graph, &req).expect("quick trip route ok");
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            eprintln!(
                "BENCH quick_trip {}: {:.1}ms ({} routes)",
                qt.id,
                ms,
                resp.routes.len()
            );
            assert!(!resp.routes.is_empty(), "empty routes for {}", qt.id);
            assert_eq!(resp.engine, "rust-axum-v1");
            let mut ids = HashSet::new();
            for r in &resp.routes {
                assert!(
                    ids.insert(&r.id),
                    "duplicate route id {} in {}",
                    r.id,
                    qt.id
                );
            }
        }

        // Route newly imported KRL/LRT corridors
        for (name, origin, dest) in [
            ("priok-blokm", [106.8810, -6.1110], [106.7985, -6.2442]),
            ("kalideres-hi", [106.7043, -6.1656], [106.8230, -6.1919]),
            ("cakung-scbd", [106.9522, -6.2194], [106.8098, -6.2248]),
            ("harjamukti-dukuh", [106.8973, -6.3733], [106.8230, -6.2016]),
        ] {
            let req = RouteRequest {
                origin: RouteEndpoint {
                    label: name.to_string(),
                    coord: origin,
                    place_id: None,
                    is_pin_drop: Some(true),
                },
                destination: RouteEndpoint {
                    label: "dest".to_string(),
                    coord: dest,
                    place_id: None,
                    is_pin_drop: Some(true),
                },
                preferences: DEFAULT_PREFERENCES,
                conditions: vec![],
                day_of_week: None,
                departure_hour: Some(10.0),
                use_live_context: None,
                live_rain: None,
                live_heavy_rain: None,
                flood_zones: None,
                regions: None,
                kecamatan_weather: None,
                weather_overrides: None,
                alerts: None,
            };
            let t0 = Instant::now();
            let resp = route_trip_with_graph(&net, &graph, &req).expect("new corridor route ok");
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            eprintln!(
                "BENCH corridor {name}: {:.1}ms ({} routes)",
                ms,
                resp.routes.len()
            );
            assert!(!resp.routes.is_empty(), "empty routes for {name}");
        }

        // Verify fractional operating hour parity (lrt-jkt opens 5.5)
        let lrt_jkt = net.line("lrt-jkt").expect("lrt-jkt exists");
        assert!(!is_line_open_at_hour(lrt_jkt, 5.25));
        assert!(is_line_open_at_hour(lrt_jkt, 5.75));
        let krl_bogor = net.line("krl-bogor").expect("krl-bogor exists");
        assert!(is_line_open_at_hour(krl_bogor, 23.25));
        assert!(!is_line_open_at_hour(krl_bogor, 23.75));
    }

    #[test]
    fn dipml_shifts_duration_and_ranking_across_wed_sun_cfd_rain_and_flood() {
        use crate::models::{FloodSeverity, FloodZone, TrafficConfidence};

        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let net = TransitNetwork::load_from_dir(&data_dir).expect("load canonical network");
        let graph = RoutingGraph::build(&net);
        let dipml = DipmlTraffic::load_from_dir(&data_dir).expect("load dipml traffic");

        let make_req = |origin: Coord,
                        dest: Coord,
                        dow: i32,
                        hour: f64,
                        conditions: Vec<ConditionId>,
                        flood_zones: Option<Vec<FloodZone>>| RouteRequest {
            origin: RouteEndpoint {
                label: "Origin".to_string(),
                coord: origin,
                place_id: None,
                is_pin_drop: None,
            },
            destination: RouteEndpoint {
                label: "Dest".to_string(),
                coord: dest,
                place_id: None,
                is_pin_drop: None,
            },
            preferences: DEFAULT_PREFERENCES,
            conditions,
            day_of_week: Some(dow),
            departure_hour: Some(hour),
            use_live_context: Some(true),
            live_rain: None,
            live_heavy_rain: None,
            flood_zones,
            regions: None,
            kecamatan_weather: None,
            weather_overrides: None,
            alerts: None,
        };

        let gi = [106.8208, -6.1950];
        let kota_tua = [106.8133, -6.1352];

        // 1. Wed 18:00 vs Sun 18:00 on Thamrin/Sudirman (GI -> Kota Tua)
        let wed = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(gi, kota_tua, 2, 18.0, vec![], None),
        )
        .expect("wed route ok");
        let sun = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(gi, kota_tua, 6, 18.0, vec![], None),
        )
        .expect("sun route ok");

        fn find_tj1(r: &RouteResponse) -> Option<&RouteOption> {
            r.routes.iter().find(|opt| {
                opt.legs.len() == 3
                    && opt
                        .legs
                        .iter()
                        .any(|l| l.line_id.as_deref() == Some("tj-1"))
            })
        }
        fn find_car(r: &RouteResponse) -> Option<&RouteOption> {
            r.routes
                .iter()
                .find(|opt| opt.id == "route-ojol-car-direct")
        }

        let wed_tj1 = find_tj1(&wed).expect("wed tj-1");
        let sun_tj1 = find_tj1(&sun).expect("sun tj-1");
        assert!(
            wed_tj1.dipml.as_ref().unwrap().added_minutes
                > sun_tj1.dipml.as_ref().unwrap().added_minutes,
            "expected Wed 18:00 TJ 1 added minutes > Sun 18:00"
        );
        assert!(
            wed_tj1.total_duration_min[1] > sun_tj1.total_duration_min[1],
            "expected Wed 18:00 TJ 1 duration > Sun 18:00"
        );

        // 2. Wed 08:00 & 18:00 Ganjil-Genap flagged on ojol_car
        let wed_am = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(gi, kota_tua, 2, 8.0, vec![], None),
        )
        .expect("wed 08:00 ok");
        assert!(
            find_car(&wed_am).expect("wed am car").legs[0]
                .dipml
                .as_ref()
                .unwrap()
                .is_ganjil_genap_active
        );
        assert!(
            find_car(&wed).expect("wed pm car").legs[0]
                .dipml
                .as_ref()
                .unwrap()
                .is_ganjil_genap_active
        );
        assert!(
            !find_car(&sun).expect("sun car").legs[0]
                .dipml
                .as_ref()
                .unwrap()
                .is_ganjil_genap_active
        );

        // 3. Sun 08:00 CFD flagging on Sudirman-Thamrin corridor
        let cfd = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(gi, kota_tua, 6, 8.0, vec![], None),
        )
        .expect("sun 08:00 cfd ok");
        let cfd_car = find_car(&cfd).expect("cfd car");
        assert!(cfd_car.legs[0].dipml.as_ref().unwrap().is_cfd_active);
        assert!(cfd_car.dipml.as_ref().unwrap().cfd_affected);

        // 4. Rain slows GoCar clearly compared to dry Mon 08:00
        let mon_dry = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(gi, kota_tua, 0, 8.0, vec![], None),
        )
        .expect("mon dry ok");
        let mon_rain = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(gi, kota_tua, 0, 8.0, vec![ConditionId::Raining], None),
        )
        .expect("mon rain ok");
        assert!(
            find_car(&mon_rain).unwrap().total_duration_min[1]
                > find_car(&mon_dry).unwrap().total_duration_min[1]
        );

        // 5. Mock moderate flood near Thamrin adds penalty to road legs, never to rail
        let flood = FloodZone {
            id: "mock-thamrin".to_string(),
            name: "Thamrin Flood".to_string(),
            severity: FloodSeverity::Moderate,
            lat: -6.1950,
            lng: 106.8208,
            radius_km: 1.0,
            polygon: None,
        };
        let flooded = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(gi, kota_tua, 2, 18.0, vec![], Some(vec![flood])),
        )
        .expect("flooded route ok");
        let flooded_car = find_car(&flooded).expect("flooded car");
        assert_eq!(
            flooded_car.legs[0].dipml.as_ref().unwrap().flood_severity,
            Some(FloodSeverity::Moderate)
        );
        assert!(flooded_car.total_duration_min[0] > find_car(&wed).unwrap().total_duration_min[0]);

        // 6. Rail immunity + JAK 37 area_estimate
        for opt in &flooded.routes {
            for leg in &opt.legs {
                if matches!(
                    leg.mode,
                    TransitMode::Mrt | TransitMode::Lrt | TransitMode::Krl
                ) {
                    let d = leg.dipml.as_ref().unwrap();
                    assert_eq!(d.multiplier, 1.0);
                    assert_eq!(d.added_minutes, 0);
                    assert_eq!(d.confidence, TrafficConfidence::RailImmune);
                    assert_eq!(d.flood_severity, None);
                }
            }
        }
        let jak37_line = net.line("jak-37").expect("jak-37 exists");
        let ctx_wed = build_dipml_context_with_kecamatan(
            &make_req(gi, kota_tua, 2, 18.0, vec![], None),
            &HashSet::new(),
            Arc::new(KecamatanData::empty()),
        );
        let jak37_eval = dipml.evaluate_leg_dipml(
            jak37_line.mode,
            Some(&jak37_line.id),
            &jak37_line.paths[0],
            Some(jak37_line),
            &ctx_wed,
            10,
            14,
            0,
            0,
        );
        assert_eq!(jak37_eval.dipml.confidence, TrafficConfidence::AreaEstimate);
    }

    #[test]
    fn active_conditions_outrank_conflicting_saved_preferences() {
        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let net = TransitNetwork::load_from_dir(&data_dir).expect("load canonical network");
        let graph = RoutingGraph::build(&net);
        let dipml = DipmlTraffic::load_from_dir(&data_dir).expect("load dipml traffic");

        let tight_prefs = Preferences {
            max_walk_meters: 400,
            allow_ojol_moto: true,
            allow_ojol_car: true,
            max_budget_idr: Some(10_000),
            max_transfers: Some(0),
        };
        let make_req = |origin: Coord,
                        dest: Coord,
                        prefs: Preferences,
                        conditions: Vec<ConditionId>| RouteRequest {
            origin: RouteEndpoint {
                label: "Origin".to_string(),
                coord: origin,
                place_id: None,
                is_pin_drop: None,
            },
            destination: RouteEndpoint {
                label: "Dest".to_string(),
                coord: dest,
                place_id: None,
                is_pin_drop: None,
            },
            preferences: prefs,
            conditions,
            day_of_week: Some(2),
            departure_hour: Some(18.0),
            use_live_context: Some(false),
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: None,
            regions: None,
            kecamatan_weather: None,
            weather_overrides: None,
            alerts: None,
        };

        let thamrin_city = [106.8172, -6.1945];
        let blok_m = [106.7981, -6.2445];
        let gi = [106.8208, -6.1950];
        let kota_tua = [106.8133, -6.1352];
        let kemang = [106.8146, -6.2607];
        let tanah_abang = [106.8108, -6.1856];
        let kuningan = [106.8295, -6.2248];

        // 1. Thamrin City -> Blok M: baseline GoRide; raining/heavyBags/inHurry flip to MRT hybrid even bending maxBudget+maxTransfers
        let base_tb = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(thamrin_city, blok_m, tight_prefs.clone(), vec![]),
        )
        .expect("base thamrin-blokm");
        assert_eq!(base_tb.routes[0].id, "route-ojol-moto-direct");
        for cond in [
            ConditionId::Raining,
            ConditionId::HeavyBags,
            ConditionId::InHurry,
        ] {
            let res = route_trip_with_dipml(
                &net,
                &graph,
                &dipml,
                &make_req(thamrin_city, blok_m, tight_prefs.clone(), vec![cond]),
            )
            .expect("cond thamrin-blokm");
            assert!(
                res.routes[0]
                    .legs
                    .iter()
                    .any(|l| l.mode == TransitMode::Mrt),
                "expected {cond:?} to rank MRT hybrid #1 on Thamrin City->Blok M, got {} ({:?})",
                res.routes[0].id,
                res.routes[0].violations
            );
            assert!(
                !res.routes[0].violations.is_empty(),
                "expected honest violation preserved for {cond:?}"
            );
        }

        // 2. GI -> Kota Tua: Avoid crowds ranks direct GoRide #1 despite maxBudget=Rp10k
        let avoid_gk = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(
                gi,
                kota_tua,
                tight_prefs.clone(),
                vec![ConditionId::AvoidCrowds],
            ),
        )
        .expect("avoid crowds gi-kotatua");
        assert_eq!(avoid_gk.routes[0].id, "route-ojol-moto-direct");
        assert!(avoid_gk.routes[0]
            .violations
            .iter()
            .any(|v| v.rule == RuleKey::MaxBudget));

        // 3. Kemang -> GI: Raining + InHurry + allowOjolCar=false still emits honest conflict note & car option
        let mut no_car = tight_prefs.clone();
        no_car.allow_ojol_car = false;
        let rain_kg = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(
                kemang,
                gi,
                no_car,
                vec![ConditionId::Raining, ConditionId::InHurry],
            ),
        )
        .expect("rain kemang-gi");
        assert!(!rain_kg.conflict_notes.is_empty());
        assert!(rain_kg
            .routes
            .iter()
            .any(|r| r.id == "route-ojol-car-direct"));
        assert!(rain_kg.routes[0]
            .violations
            .iter()
            .any(|v| v.rule == RuleKey::OjolCar));

        // 4. Tanah Abang -> Kuningan: Heavy bags promotes GoCar over cheap/0-xfer transit
        let bags_tk = route_trip_with_dipml(
            &net,
            &graph,
            &dipml,
            &make_req(
                tanah_abang,
                kuningan,
                tight_prefs,
                vec![ConditionId::HeavyBags],
            ),
        )
        .expect("heavyBags ta-kuningan");
        assert_eq!(bags_tk.routes[0].id, "route-ojol-car-direct");
        assert!(bags_tk.routes[0]
            .violations
            .iter()
            .any(|v| v.rule == RuleKey::MaxBudget));
    }

    #[test]
    fn five_region_split_weather_and_storm_alert_matching() {
        use crate::models::{JakartaRegionId, RegionWeather, WeatherAlert, WeatherAlertSeverity};
        use std::collections::BTreeMap;

        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let net = TransitNetwork::load_from_dir(&data_dir).expect("load canonical network");
        let graph = RoutingGraph::build(&net);
        let dipml = DipmlTraffic::load_from_dir(&data_dir).expect("load dipml traffic");

        let mut regions = BTreeMap::new();
        regions.insert(
            JakartaRegionId::Selatan,
            RegionWeather {
                id: JakartaRegionId::Selatan,
                area_name: "Jakarta Selatan".to_string(),
                lat: -6.2338,
                lng: 106.8555,
                condition: "Mostly Cloudy".to_string(),
                weather_code: Some(3),
                temp_c: Some(31.0),
                humidity_pct: Some(72.0),
                is_raining: false,
                is_heavy_rain: false,
                observed_at: Some("2026-12-30 14:00:00".to_string()),
                slots: None,
                kecamatan_id: None,
                kecamatan_name: None,
                kota: Some(JakartaRegionId::Selatan),
                adm4: None,
            },
        );
        regions.insert(
            JakartaRegionId::Pusat,
            RegionWeather {
                id: JakartaRegionId::Pusat,
                area_name: "Jakarta Pusat".to_string(),
                lat: -6.1647,
                lng: 106.8454,
                condition: "Mostly Cloudy".to_string(),
                weather_code: Some(3),
                temp_c: Some(30.0),
                humidity_pct: Some(75.0),
                is_raining: false,
                is_heavy_rain: false,
                observed_at: Some("2026-12-30 14:00:00".to_string()),
                slots: None,
                kecamatan_id: None,
                kecamatan_name: None,
                kota: Some(JakartaRegionId::Pusat),
                adm4: None,
            },
        );
        regions.insert(
            JakartaRegionId::Utara,
            RegionWeather {
                id: JakartaRegionId::Utara,
                area_name: "Jakarta Utara".to_string(),
                lat: -6.1220,
                lng: 106.8000,
                condition: "Light Rain".to_string(),
                weather_code: Some(61),
                temp_c: Some(29.0),
                humidity_pct: Some(86.0),
                is_raining: true,
                is_heavy_rain: false,
                observed_at: Some("2026-12-30 14:00:00".to_string()),
                slots: None,
                kecamatan_id: None,
                kecamatan_name: None,
                kota: Some(JakartaRegionId::Utara),
                adm4: None,
            },
        );

        let storm = WeatherAlert {
            id: "dki-storm-1".to_string(),
            title: "Storm Warning".to_string(),
            severity: WeatherAlertSeverity::Moderate,
            event: "Thunderstorm".to_string(),
            kecamatan: vec!["TAMAN SARI".to_string(), "PENJARINGAN".to_string()],
            primary_kecamatan: None,
            spread_kecamatan: None,
            affected_kota: None,
            expires_at: Some("2026-12-30T16:00:00+07:00".to_string()),
            polygons: Some(vec![vec![
                [106.79, -6.16],
                [106.84, -6.16],
                [106.84, -6.11],
                [106.79, -6.11],
                [106.79, -6.16],
            ]]),
        };

        let req = RouteRequest {
            origin: RouteEndpoint {
                label: "Blok M".to_string(),
                coord: [106.7981, -6.2445],
                place_id: None,
                is_pin_drop: None,
            },
            destination: RouteEndpoint {
                label: "Kota Tua".to_string(),
                coord: [106.8133, -6.1352],
                place_id: None,
                is_pin_drop: None,
            },
            preferences: Preferences {
                max_budget_idr: Some(150_000),
                ..DEFAULT_PREFERENCES
            },
            conditions: vec![],
            day_of_week: Some(2),
            departure_hour: Some(14.0),
            use_live_context: Some(true),
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: None,
            regions: Some(regions),
            kecamatan_weather: None,
            weather_overrides: None,
            alerts: Some(vec![storm]),
        };

        let resp = route_trip_with_dipml(&net, &graph, &dipml, &req).expect("split weather ok");
        let top = &resp.routes[0];
        let sum = top.dipml.as_ref().expect("summary");
        assert_eq!(sum.start_region_id, Some(JakartaRegionId::Selatan));
        assert_eq!(sum.end_region_id, Some(JakartaRegionId::Utara));
        assert_eq!(sum.weather_split, Some(true));
        assert_eq!(
            sum.storm_alert.as_deref(),
            Some("Thunderstorm (TAMAN SARI, PENJARINGAN)")
        );
        assert!(sum.highlights[0].starts_with("Storm alert: Thunderstorm"));

        // Any road leg strictly in Selatan stays dry; any road leg touching Utara gets rain
        let ctx = build_dipml_context_with_kecamatan(
            &req,
            &HashSet::new(),
            Arc::new(KecamatanData::empty()),
        );
        let tj1 = net.line("tj-1").expect("tj-1 exists");
        let sel_leg = dipml.evaluate_leg_dipml(
            TransitMode::Tj,
            Some("tj-1"),
            &[[106.7981, -6.2445], [106.8080, -6.2280]],
            Some(tj1),
            &ctx,
            10,
            14,
            0,
            0,
        );
        let uta_leg = dipml.evaluate_leg_dipml(
            TransitMode::Tj,
            Some("tj-1"),
            &[[106.8130, -6.1450], [106.8133, -6.1352]],
            Some(tj1),
            &ctx,
            10,
            14,
            0,
            0,
        );
        assert_eq!(sel_leg.dipml.region_id, Some(JakartaRegionId::Selatan));
        assert_eq!(sel_leg.dipml.leg_raining, Some(false));
        assert_eq!(uta_leg.dipml.region_id, Some(JakartaRegionId::Utara));
        assert_eq!(uta_leg.dipml.leg_raining, Some(true));
        assert!(
            uta_leg.dipml.multiplier > sel_leg.dipml.multiplier,
            "Utara raining TJ 1 ({}) should exceed Selatan dry TJ 1 ({})",
            uta_leg.dipml.multiplier,
            sel_leg.dipml.multiplier
        );

        // Any MRT leg staying strictly in Selatan/Pusat stays dry & immune
        for opt in &resp.routes {
            for leg in &opt.legs {
                if leg.mode == TransitMode::Mrt {
                    let d = leg.dipml.as_ref().unwrap();
                    assert_eq!(d.multiplier, 1.0);
                    assert_eq!(d.leg_raining, Some(false));
                }
            }
        }
    }

    #[test]
    fn exact_kecamatan_weather_and_dki_only_alert_matching() {
        use crate::models::{JakartaRegionId, RegionWeather, WeatherAlert, WeatherAlertSeverity};
        use std::collections::BTreeMap;

        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let net = TransitNetwork::load_from_dir(&data_dir).expect("load canonical network");
        let graph = RoutingGraph::build(&net);
        let dipml = DipmlTraffic::load_from_dir(&data_dir).expect("load dipml traffic");
        let kec = Arc::new(KecamatanData::load_from_dir(&data_dir).expect("load kecamatan"));

        let mut regions = BTreeMap::new();
        regions.insert(
            JakartaRegionId::Selatan,
            RegionWeather {
                id: JakartaRegionId::Selatan,
                area_name: "Jakarta Selatan".to_string(),
                lat: -6.2338,
                lng: 106.8555,
                condition: "Mostly Cloudy".to_string(),
                weather_code: Some(3),
                temp_c: Some(30.0),
                humidity_pct: Some(74.0),
                is_raining: false,
                is_heavy_rain: false,
                observed_at: Some("2026-12-30 18:00:00".to_string()),
                slots: None,
                kecamatan_id: None,
                kecamatan_name: None,
                kota: Some(JakartaRegionId::Selatan),
                adm4: None,
            },
        );
        regions.insert(
            JakartaRegionId::Pusat,
            RegionWeather {
                id: JakartaRegionId::Pusat,
                area_name: "Jakarta Pusat".to_string(),
                lat: -6.1647,
                lng: 106.8454,
                condition: "Mostly Cloudy".to_string(),
                weather_code: Some(3),
                temp_c: Some(29.0),
                humidity_pct: Some(76.0),
                is_raining: false,
                is_heavy_rain: false,
                observed_at: Some("2026-12-30 18:00:00".to_string()),
                slots: None,
                kecamatan_id: None,
                kecamatan_name: None,
                kota: Some(JakartaRegionId::Pusat),
                adm4: None,
            },
        );

        let mut kec_weather = BTreeMap::new();
        kec_weather.insert(
            "jaksel-jagakarsa".to_string(),
            RegionWeather {
                id: JakartaRegionId::Selatan,
                area_name: "Jagakarsa".to_string(),
                lat: -6.32537,
                lng: 106.81925,
                condition: "Light Rain".to_string(),
                weather_code: Some(61),
                temp_c: Some(26.0),
                humidity_pct: Some(95.0),
                is_raining: true,
                is_heavy_rain: false,
                observed_at: Some("2026-12-30 18:00:00".to_string()),
                slots: None,
                kecamatan_id: Some("jaksel-jagakarsa".to_string()),
                kecamatan_name: Some("Jagakarsa".to_string()),
                kota: Some(JakartaRegionId::Selatan),
                adm4: Some("31.74.09.1001".to_string()),
            },
        );

        // 1. Rogue Bogor alert (no polygon overlap) must NEVER match DKI route
        let bogor_alert = WeatherAlert {
            id: "bogor-rogue".to_string(),
            title: "Bogor Storm".to_string(),
            severity: WeatherAlertSeverity::Severe,
            event: "Hujan Lebat".to_string(),
            kecamatan: vec!["BABAKAN MADANG".to_string(), "CIGOMBONG".to_string()],
            primary_kecamatan: None,
            spread_kecamatan: None,
            affected_kota: None,
            expires_at: Some("2026-12-30T21:00:00+07:00".to_string()),
            polygons: None,
        };
        // 2. Mixed alert without polygon matches Jagakarsa by name and strips Bogor names from label
        let dki_mixed_alert = WeatherAlert {
            id: "dki-jagakarsa".to_string(),
            title: "DKI Warning".to_string(),
            severity: WeatherAlertSeverity::Moderate,
            event: "Hujan Lebat".to_string(),
            kecamatan: vec!["BABAKAN MADANG".to_string(), "Jagakarsa".to_string()],
            primary_kecamatan: None,
            spread_kecamatan: None,
            affected_kota: None,
            expires_at: Some("2026-12-30T21:00:00+07:00".to_string()),
            polygons: None,
        };

        let req_bogor = RouteRequest {
            origin: RouteEndpoint {
                label: "SMAN 49".to_string(),
                coord: [106.81981, -6.32474],
                place_id: None,
                is_pin_drop: Some(true),
            },
            destination: RouteEndpoint {
                label: "Grand Indonesia".to_string(),
                coord: [106.8208, -6.1950],
                place_id: None,
                is_pin_drop: None,
            },
            preferences: Preferences {
                max_budget_idr: Some(150_000),
                ..DEFAULT_PREFERENCES
            },
            conditions: vec![],
            day_of_week: Some(2),
            departure_hour: Some(18.0),
            use_live_context: Some(true),
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: None,
            regions: Some(regions.clone()),
            kecamatan_weather: Some(kec_weather.clone()),
            weather_overrides: None,
            alerts: Some(vec![bogor_alert]),
        };
        let resp_bogor =
            route_trip_with_dipml_and_kecamatan(&net, &graph, &dipml, &kec, &req_bogor)
                .expect("bogor filtered ok");
        let top_bogor = &resp_bogor.routes[0];
        let sum_bogor = top_bogor.dipml.as_ref().expect("summary");
        assert_eq!(
            sum_bogor.start_kecamatan_id.as_deref(),
            Some("jaksel-jagakarsa")
        );
        assert_eq!(sum_bogor.start_kecamatan_name.as_deref(), Some("Jagakarsa"));
        assert_eq!(
            sum_bogor.end_kecamatan_id.as_deref(),
            Some("jaksel-setiabudi")
        );
        assert_eq!(sum_bogor.weather_split, Some(true));
        assert_eq!(sum_bogor.storm_alert, None);

        // Origin leg carries exact Jagakarsa label + rain, overriding coarse dry Selatan
        let first_leg_d = top_bogor.legs[0].dipml.as_ref().expect("first leg dipml");
        assert_eq!(first_leg_d.region_label.as_deref(), Some("Jagakarsa"));
        assert_eq!(
            first_leg_d.kecamatan_id.as_deref(),
            Some("jaksel-jagakarsa")
        );
        assert_eq!(first_leg_d.leg_raining, Some(true));

        // Uncached final walk leg (Bundaran HI / Menteng -> GI) falls back cleanly to "Central Jakarta" (dry)
        let last_leg_d = top_bogor
            .legs
            .last()
            .expect("last leg")
            .dipml
            .as_ref()
            .expect("last leg dipml");
        assert_eq!(last_leg_d.region_label.as_deref(), Some("Central Jakarta"));
        assert_eq!(last_leg_d.kecamatan_id.as_deref(), Some("jakpus-menteng"));
        assert_eq!(last_leg_d.leg_raining, Some(false));

        // Mixed alert matches Jagakarsa by name and strips Bogor name from stormAlert
        let mut req_dki = req_bogor;
        req_dki.alerts = Some(vec![dki_mixed_alert]);
        let resp_dki = route_trip_with_dipml_and_kecamatan(&net, &graph, &dipml, &kec, &req_dki)
            .expect("dki matched ok");
        assert_eq!(
            resp_dki.routes[0]
                .dipml
                .as_ref()
                .unwrap()
                .storm_alert
                .as_deref(),
            Some("Hujan Lebat (JAGAKARSA)")
        );
    }

    #[test]
    fn live_rain_or_storm_prefers_ojol_car_over_ojol_moto_and_respects_dry_and_no_car() {
        use crate::models::{JakartaRegionId, RegionWeather, WeatherAlert, WeatherAlertSeverity};
        use std::collections::BTreeMap;

        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let net = TransitNetwork::load_from_dir(&data_dir).expect("load canonical network");
        let graph = RoutingGraph::build(&net);
        let dipml = DipmlTraffic::load_from_dir(&data_dir).expect("load dipml traffic");
        let kec = Arc::new(KecamatanData::load_from_dir(&data_dir).expect("load kecamatan"));

        let sman49 = [106.81981, -6.32474];
        let ancol = [106.8451, -6.1256];

        let mut dry_regions = BTreeMap::new();
        for id in JakartaRegionId::ALL {
            let (lat, lng) = id.lat_lng();
            dry_regions.insert(
                id,
                RegionWeather {
                    id,
                    area_name: id.area_name().to_string(),
                    lat,
                    lng,
                    condition: "Partly Cloudy".to_string(),
                    weather_code: Some(2),
                    temp_c: Some(30.0),
                    humidity_pct: Some(72.0),
                    is_raining: false,
                    is_heavy_rain: false,
                    observed_at: Some("2026-12-31 17:00:00".to_string()),
                    slots: None,
                    kecamatan_id: None,
                    kecamatan_name: None,
                    kota: Some(id),
                    adm4: None,
                },
            );
        }

        let mut rainy_jagakarsa = BTreeMap::new();
        rainy_jagakarsa.insert(
            "jaksel-jagakarsa".to_string(),
            RegionWeather {
                id: JakartaRegionId::Selatan,
                area_name: "Jagakarsa".to_string(),
                lat: -6.32537,
                lng: 106.81925,
                condition: "Thunderstorm".to_string(),
                weather_code: Some(95),
                temp_c: Some(26.0),
                humidity_pct: Some(94.0),
                is_raining: true,
                is_heavy_rain: true,
                observed_at: Some("2026-12-31 17:00:00".to_string()),
                slots: None,
                kecamatan_id: Some("jaksel-jagakarsa".to_string()),
                kecamatan_name: Some("Jagakarsa".to_string()),
                kota: Some(JakartaRegionId::Selatan),
                adm4: Some("31.74.09.1001".to_string()),
            },
        );

        let storm_alert = WeatherAlert {
            id: "dki-jagakarsa-storm".to_string(),
            title: "Thunderstorm".to_string(),
            severity: WeatherAlertSeverity::Moderate,
            event: "Hujan Lebat dan Petir".to_string(),
            kecamatan: vec!["JAGAKARSA".to_string()],
            primary_kecamatan: Some(vec!["JAGAKARSA".to_string()]),
            spread_kecamatan: None,
            affected_kota: Some(vec![JakartaRegionId::Selatan]),
            expires_at: Some("2026-12-31T20:00:00+07:00".to_string()),
            polygons: None,
        };

        let make_req = |prefs: Preferences,
                        kec_weather: Option<BTreeMap<String, RegionWeather>>,
                        alerts: Option<Vec<WeatherAlert>>| RouteRequest {
            origin: RouteEndpoint {
                label: "SMAN 49".to_string(),
                coord: sman49,
                place_id: None,
                is_pin_drop: Some(true),
            },
            destination: RouteEndpoint {
                label: "Ancol".to_string(),
                coord: ancol,
                place_id: Some("place-ancol".to_string()),
                is_pin_drop: None,
            },
            preferences: prefs,
            conditions: vec![],
            day_of_week: Some(3),
            departure_hour: Some(17.0),
            use_live_context: Some(true),
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: None,
            regions: Some(dry_regions.clone()),
            kecamatan_weather: kec_weather,
            weather_overrides: None,
            alerts,
        };

        // 1. Rainy/stormy Jagakarsa (manual raining OFF, useLiveContext ON) -> ojol_car leads over ojol_moto
        let wet_resp = route_trip_with_dipml_and_kecamatan(
            &net,
            &graph,
            &dipml,
            &kec,
            &make_req(
                DEFAULT_PREFERENCES,
                Some(rainy_jagakarsa.clone()),
                Some(vec![storm_alert.clone()]),
            ),
        )
        .expect("wet route ok");
        let first_car = wet_resp
            .routes
            .iter()
            .position(|r| r.legs.iter().any(|l| l.mode == TransitMode::OjolCar))
            .expect("wet route includes ojol_car");
        let first_moto = wet_resp
            .routes
            .iter()
            .position(|r| r.legs.iter().any(|l| l.mode == TransitMode::OjolMoto));
        assert_eq!(
            first_car, 0,
            "expected ojol_car route #1 on rainy/stormy SMAN 49 -> Ancol, got {} ({:?})",
            wet_resp.routes[0].id, wet_resp.routes[0].violations
        );
        if let Some(moto_i) = first_moto {
            assert!(first_car < moto_i);
        }
        // Any route whose ojol_moto leg actually hits live rain or storm alert must carry ConditionConflict (Hard)
        for r in &wet_resp.routes {
            let moto_wet = r.legs.iter().any(|l| {
                l.mode == TransitMode::OjolMoto
                    && l.dipml
                        .as_ref()
                        .is_some_and(|d| d.leg_raining == Some(true) || d.storm_alert.is_some())
            });
            let has_hard_cc = r
                .violations
                .iter()
                .any(|v| v.rule == RuleKey::ConditionConflict && v.severity == RuleSeverity::Hard);
            assert_eq!(
                has_hard_cc, moto_wet,
                "route {} ConditionConflict mismatch (moto_wet={moto_wet}, violations={:?})",
                r.id, r.violations
            );
        }

        // 2. Light-rain test (BMKG code 61, NO storm alert) -> still picks ojol_car ahead of ojol_moto
        let mut light_rain_jagakarsa = rainy_jagakarsa.clone();
        if let Some(rw) = light_rain_jagakarsa.get_mut("jaksel-jagakarsa") {
            rw.condition = "Light Rain".to_string();
            rw.weather_code = Some(61);
            rw.is_heavy_rain = false;
        }
        let light_resp = route_trip_with_dipml_and_kecamatan(
            &net,
            &graph,
            &dipml,
            &kec,
            &make_req(DEFAULT_PREFERENCES, Some(light_rain_jagakarsa), None),
        )
        .expect("light rain route ok");
        let light_car = light_resp
            .routes
            .iter()
            .position(|r| r.legs.iter().any(|l| l.mode == TransitMode::OjolCar))
            .expect("light rain includes ojol_car");
        let light_moto = light_resp
            .routes
            .iter()
            .position(|r| r.legs.iter().any(|l| l.mode == TransitMode::OjolMoto));
        if let Some(moto_i) = light_moto {
            assert!(
                light_car < moto_i,
                "expected ojol_car ({light_car}) ahead of ojol_moto ({moto_i}) in live light rain"
            );
        }
        for r in &light_resp.routes {
            let moto_wet = r.legs.iter().any(|l| {
                l.mode == TransitMode::OjolMoto
                    && l.dipml
                        .as_ref()
                        .is_some_and(|d| d.leg_raining == Some(true) || d.storm_alert.is_some())
            });
            if moto_wet {
                assert!(r.violations.iter().any(|v| {
                    v.rule == RuleKey::ConditionConflict && v.severity == RuleSeverity::Hard
                }));
            }
        }

        // 3. Dry Jagakarsa -> ojol_moto still preferred normally ahead of ojol_car
        let dry_resp = route_trip_with_dipml_and_kecamatan(
            &net,
            &graph,
            &dipml,
            &kec,
            &make_req(DEFAULT_PREFERENCES, None, None),
        )
        .expect("dry route ok");
        let dry_moto = dry_resp
            .routes
            .iter()
            .position(|r| r.legs.iter().any(|l| l.mode == TransitMode::OjolMoto))
            .expect("dry route includes ojol_moto");
        let dry_car = dry_resp
            .routes
            .iter()
            .position(|r| r.legs.iter().any(|l| l.mode == TransitMode::OjolCar));
        if let Some(car_i) = dry_car {
            assert!(
                dry_moto < car_i,
                "expected dry route to prefer ojol_moto ({dry_moto}) ahead of ojol_car ({car_i})"
            );
        }
        assert!(dry_resp.routes.iter().all(|r| !r
            .violations
            .iter()
            .any(|v| v.rule == RuleKey::ConditionConflict)));

        // 4. allowOjolCar = false respected transparently (car NEVER labeled best_match; conflict note emitted)
        let mut no_car_prefs = DEFAULT_PREFERENCES;
        no_car_prefs.allow_ojol_car = false;
        let no_car_resp = route_trip_with_dipml_and_kecamatan(
            &net,
            &graph,
            &dipml,
            &kec,
            &make_req(no_car_prefs, Some(rainy_jagakarsa), Some(vec![storm_alert])),
        )
        .expect("no car route ok");
        assert!(!no_car_resp.conflict_notes.is_empty());
        for r in &no_car_resp.routes {
            if r.legs.iter().any(|l| l.mode == TransitMode::OjolCar) {
                assert_ne!(
                    r.tier,
                    RouteTier::BestMatch,
                    "ojol_car route {} must never be best_match when allowOjolCar=false",
                    r.id
                );
                assert!(r.violations.iter().any(|v| v.rule == RuleKey::OjolCar));
            }
        }
    }

    fn make_stub_leg(
        id: &str,
        mode: TransitMode,
        line_id: Option<&str>,
        fare: [u64; 2],
    ) -> RouteLeg {
        RouteLeg {
            id: id.to_string(),
            mode,
            line_id: line_id.map(str::to_string),
            line_code: line_id.map(str::to_string),
            line_name: None,
            color: "#000000".to_string(),
            from_name: "A".to_string(),
            to_name: "B".to_string(),
            stop_count: Some(2),
            distance_meters: 1000,
            duration_min: [5, 8],
            wait_min: (mode != TransitMode::Walk).then_some([4, 8]),
            fare_idr: fare,
            geometry: vec![[106.82, -6.20], [106.83, -6.20]],
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: None,
            dipml: None,
        }
    }

    #[test]
    fn integrated_tj_transfer_and_jaklingko_cap_fares() {
        let net = test_network();
        let dipml = DipmlTraffic::neutral();
        let req = base_req(vec![], DEFAULT_PREFERENCES, 10.0);
        let conds = HashSet::new();
        let ctx =
            build_dipml_context_with_kecamatan(&req, &conds, Arc::new(KecamatanData::empty()));

        // Consecutive TJ -> walk -> TJ shares a single Rp3,500 fare
        let tj_walk_tj = vec![
            make_stub_leg("l0", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
            make_stub_leg("l1", TransitMode::Walk, None, [0, 0]),
            make_stub_leg("l2", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
        ];
        let stats = summarize_legs(&tj_walk_tj);
        assert_eq!(stats.total_fare_idr, [3500, 3500]);
        assert!(!stats.jaklingko_capped);

        // Direct TJ -> TJ without walk also shares a single Rp3,500 fare
        let tj_direct_tj = vec![
            make_stub_leg("l0", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
            make_stub_leg("l1", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
        ];
        let stats_direct = summarize_legs(&tj_direct_tj);
        assert_eq!(stats_direct.total_fare_idr, [3500, 3500]);
        assert!(!stats_direct.jaklingko_capped);

        // Non-walk intervening leg (Mikrotrans Rp0) breaks consecutive TJ run
        let tj_mikro_tj = vec![
            make_stub_leg("l0", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
            make_stub_leg("l1", TransitMode::Mikrotrans, Some("jak-31"), [0, 0]),
            make_stub_leg("l2", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
        ];
        let stats_mikro = summarize_legs(&tj_mikro_tj);
        assert_eq!(stats_mikro.total_fare_idr, [7000, 7000]);
        assert!(!stats_mikro.jaklingko_capped);

        // TJ (3,500) + MRT (10,000) > 10,000 -> [10,000, 13,500] + bilingual summaryNote
        let tj_mrt = vec![
            make_stub_leg("l0", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
            make_stub_leg("l1", TransitMode::Mrt, Some("mrt-ns"), [10_000, 10_000]),
        ];
        let stats_cap = summarize_legs(&tj_mrt);
        assert_eq!(stats_cap.total_fare_idr, [10_000, 13_500]);
        assert!(stats_cap.jaklingko_capped);
        let opt_cap = evaluate_candidate(
            &net,
            &dipml,
            &ctx,
            "cap-test".to_string(),
            tj_mrt,
            &req,
            &conds,
            10.0,
            false,
        );
        let note = opt_cap.summary_note.expect("expected jaklingko cap note");
        assert_eq!(
            note.en,
            "Up to Rp10k transit cap with JakLingko card/app (TJ + MRT/LRT)."
        );
        assert_eq!(
            note.id,
            "Tarif transum maks Rp10rb dengan kartu/aplikasi JakLingko (TJ + MRT/LRT)."
        );

        // Ojol bridge fares remain untouched on top of the [10,000, regular_total] cap
        let ojol_tj_mrt = vec![
            make_stub_leg("l0", TransitMode::OjolMoto, None, [12_000, 15_000]),
            make_stub_leg("l1", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
            make_stub_leg("l2", TransitMode::Mrt, Some("mrt-ns"), [10_000, 10_000]),
        ];
        let stats_ojol = summarize_legs(&ojol_tj_mrt);
        assert_eq!(stats_ojol.total_fare_idr, [22_000, 28_500]);
        assert!(stats_ojol.jaklingko_capped);

        // TJ + MRT <= 10,000 is not capped
        let tj_mrt_low = vec![
            make_stub_leg("l0", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
            make_stub_leg("l1", TransitMode::Mrt, Some("mrt-ns"), [3000, 3000]),
        ];
        let stats_low = summarize_legs(&tj_mrt_low);
        assert_eq!(stats_low.total_fare_idr, [6500, 6500]);
        assert!(!stats_low.jaklingko_capped);

        // TJ + LRT > 10,000 is capped
        let tj_lrt_high = vec![
            make_stub_leg("l0", TransitMode::Tj, Some("tj-1"), [3500, 3500]),
            make_stub_leg("l1", TransitMode::Lrt, Some("lrt-jkt"), [8500, 8500]),
        ];
        let stats_lrt = summarize_legs(&tj_lrt_high);
        assert_eq!(stats_lrt.total_fare_idr, [10_000, 12_000]);
        assert!(stats_lrt.jaklingko_capped);
    }

    #[test]
    fn overnight_operating_window_and_generalized_amari_note() {
        let overnight_line = TransitLine {
            id: "night-shuttle".to_string(),
            code: "NS".to_string(),
            name: "Overnight 22-05".to_string(),
            mode: TransitMode::Tj,
            color: "#000000".to_string(),
            is_loop: None,
            one_way: None,
            operating_hours: OperatingHours {
                open: 22.0,
                close: 5.0,
                is_24h: None,
            },
            headway_min: [15, 25],
            base_fare_idr: 3500,
            fare_per_km_idr: None,
            paths: vec![],
            stop_ids: vec![],
            direction_note: None,
            tier: Some("feeder".to_string()),
            source: None,
        };
        assert!(!is_line_open_at_hour(&overnight_line, 21.5));
        assert!(is_line_open_at_hour(&overnight_line, 22.0));
        assert!(is_line_open_at_hour(&overnight_line, 23.5));
        assert!(is_line_open_at_hour(&overnight_line, 0.0));
        assert!(is_line_open_at_hour(&overnight_line, 4.9));
        assert!(!is_line_open_at_hour(&overnight_line, 5.0));
        assert!(!is_line_open_at_hour(&overnight_line, 12.0));

        // Canonical network: jak-47 fixed to 05-22, exactly 14 BRT corridors are 24h, tj-6 gets AMARI note
        let data_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("data");
        let net = TransitNetwork::load_from_dir(&data_dir).expect("load canonical network");
        let jak47 = net.line("jak-47").expect("jak-47 exists");
        assert_eq!(jak47.operating_hours.open, 5.0);
        assert_eq!(jak47.operating_hours.close, 22.0);
        assert_ne!(jak47.operating_hours.is_24h, Some(true));
        let is24h_count = net
            .lines()
            .iter()
            .filter(|l| l.operating_hours.is_24h == Some(true))
            .count();
        assert_eq!(is24h_count, 14);

        let dipml = DipmlTraffic::neutral();
        let req = base_req(vec![], DEFAULT_PREFERENCES, 2.0);
        let conds = HashSet::new();
        let ctx =
            build_dipml_context_with_kecamatan(&req, &conds, Arc::new(KecamatanData::empty()));
        let tj6_leg = make_stub_leg("l0", TransitMode::Tj, Some("tj-6"), [3500, 3500]);
        let opt = evaluate_candidate(
            &net,
            &dipml,
            &ctx,
            "amari-tj6".to_string(),
            vec![tj6_leg],
            &req,
            &conds,
            2.0,
            true,
        );
        let note = opt
            .summary_note
            .expect("expected AMARI summary note for tj-6");
        assert!(note.en.contains("AMARI"), "unexpected note: {}", note.en);
        assert!(note.id.contains("AMARI"), "unexpected note: {}", note.id);
    }

    #[test]
    fn search_graph_applies_rain_and_heavy_bags_to_transfer_walks() {
        // Use rail-immune MRT edges so dipml rain traffic multiplier (1.0) does not mask
        // the isolated transfer-walk slowdown from active raining + heavy_bags flags.
        let mk_stop = |id: &str, coord: Coord, line_id: &str| Stop {
            id: id.to_string(),
            name: id.to_string(),
            mode: TransitMode::Mrt,
            coord,
            district: "Central Jakarta".to_string(),
            line_ids: vec![line_id.to_string()],
            is_interchange: Some(true),
        };
        let mk_line = |id: &str, stop_ids: Vec<&str>| TransitLine {
            id: id.to_string(),
            code: id.to_string(),
            name: id.to_string(),
            mode: TransitMode::Mrt,
            color: "#1D2530".to_string(),
            is_loop: None,
            one_way: None,
            operating_hours: OperatingHours {
                open: 5.0,
                close: 22.0,
                is_24h: None,
            },
            headway_min: [4, 6],
            base_fare_idr: 3500,
            fare_per_km_idr: None,
            paths: vec![],
            stop_ids: stop_ids.into_iter().map(str::to_string).collect(),
            direction_note: None,
            tier: Some("rail".to_string()),
            source: None,
        };

        let stops = vec![
            mk_stop("s-start-a", [106.8000, -6.2000], "mrt-a"),
            mk_stop("s-a1", [106.8040, -6.2000], "mrt-a"),
            mk_stop("s-b1", [106.8040, -6.20405], "mrt-b"),
            mk_stop("s-end-b", [106.8080, -6.20405], "mrt-b"),
            mk_stop("s-c-detour", [106.8040, -6.2600], "mrt-c"),
            mk_stop("s-start-c", [106.8000, -6.2000], "mrt-c"),
            mk_stop("s-end-c", [106.8080, -6.20405], "mrt-c"),
        ];
        // Keep start/end distinct per line and enter/exit via both pairs so transfer cost
        // is isolated strictly to the 450m walk between s-a1 and s-b1.
        let net = TransitNetwork::from_payload(TransitNetworkPayload {
            version: "1.0.0".to_string(),
            updated_at: "2027-01-02".to_string(),
            lines: vec![
                mk_line("mrt-a", vec!["s-start-a", "s-a1"]),
                mk_line("mrt-b", vec!["s-b1", "s-end-b"]),
                mk_line("mrt-c", vec!["s-start-c", "s-c-detour", "s-end-c"]),
            ],
            stops,
            crowded_hub_ids: vec![],
        });
        let graph = RoutingGraph::build(&net);
        let dipml = DipmlTraffic::neutral();
        let balanced = SEARCH_PROFILES
            .iter()
            .find(|p| p.id == "balanced")
            .expect("balanced profile");

        let make_acc = |idx: usize| AccessOption {
            stop_idx: idx,
            kind: AccessKind::Walk,
            distance_meters: 50,
            duration_min: [1, 1],
            fare_idr: [0, 0],
            dipml: None,
        };
        let origins = vec![make_acc(0), make_acc(5)];
        let destinations = vec![make_acc(3), make_acc(6)];

        let dry_conds = HashSet::new();
        let dry_req = base_req(vec![], DEFAULT_PREFERENCES, 10.0);
        let dry_ctx = build_dipml_context_with_kecamatan(
            &dry_req,
            &dry_conds,
            Arc::new(KecamatanData::empty()),
        );
        let dry_sol = search_graph(
            &net,
            &graph,
            &dipml,
            &dry_ctx,
            &HashMap::new(),
            &origins,
            &destinations,
            balanced,
            &dry_conds,
            10.0,
            false,
        )
        .expect("dry solution");
        assert!(
            dry_sol
                .edges
                .iter()
                .any(|e| matches!(e, GraphEdge::Transfer { .. })),
            "expected dry search to take shorter transfer route (mrt-a -> 450m walk -> mrt-b)"
        );

        let wet_conds: HashSet<ConditionId> = [ConditionId::Raining, ConditionId::HeavyBags]
            .into_iter()
            .collect();
        let wet_req = base_req(
            vec![ConditionId::Raining, ConditionId::HeavyBags],
            DEFAULT_PREFERENCES,
            10.0,
        );
        let wet_ctx = build_dipml_context_with_kecamatan(
            &wet_req,
            &wet_conds,
            Arc::new(KecamatanData::empty()),
        );
        let wet_sol = search_graph(
            &net,
            &graph,
            &dipml,
            &wet_ctx,
            &HashMap::new(),
            &origins,
            &destinations,
            balanced,
            &wet_conds,
            10.0,
            false,
        )
        .expect("wet solution");
        assert!(
            wet_sol
                .edges
                .iter()
                .all(|e| !matches!(e, GraphEdge::Transfer { .. })),
            "expected rain + heavyBags search to avoid 450m transfer walk and take direct mrt-c"
        );
    }
}
