use crate::models::{Coord, DeepLink, TransitMode};

pub const EARTH_RADIUS_M: f64 = 6_371_000.0;

/// Core + Greater DKI Jakarta sanity bounds `[min_lng, min_lat, max_lng, max_lat]`.
pub const JAKARTA_MIN_LNG: f64 = 106.66;
pub const JAKARTA_MAX_LNG: f64 = 107.02;
pub const JAKARTA_MIN_LAT: f64 = -6.42;
pub const JAKARTA_MAX_LAT: f64 = -6.05;

const TO_RAD: f64 = std::f64::consts::PI / 180.0;

#[derive(Debug, Clone, PartialEq)]
pub struct PolylineProjection {
    pub segment_index: usize,
    pub t: f64,
    pub point: Coord,
    pub distance_meters: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SlicedPolyline {
    pub geometry: Vec<Coord>,
    pub distance_meters: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OjolEstimate {
    pub distance_meters: u32,
    pub duration_min: [u32; 2],
    pub fare_idr: [u64; 2],
}

#[derive(Debug, Clone, Copy, Default)]
pub struct WalkOptions {
    pub heavy_bags: bool,
    pub raining: bool,
    pub heavy_rain: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct OjolMotoOptions {
    pub in_hurry: bool,
    pub after_hours: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct OjolCarOptions {
    pub raining: bool,
    pub heavy_rain: bool,
    pub after_hours: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SliceOptions {
    pub is_loop: bool,
    pub one_way: bool,
}

/// Canonical transit mode display colors.
pub fn mode_color(mode: TransitMode) -> &'static str {
    match mode {
        TransitMode::Walk => "#525C68",
        TransitMode::Mrt => "#1D2530",
        TransitMode::Lrt => "#7C3AED",
        TransitMode::Krl => "#D13438",
        TransitMode::Tj => "#0B63B6",
        TransitMode::Mikrotrans => "#D97706",
        TransitMode::OjolMoto => "#15803D",
        TransitMode::OjolCar => "#0F766E",
    }
}

/// Check whether both coordinate components are finite numbers.
pub fn is_finite_coord(coord: Coord) -> bool {
    coord[0].is_finite() && coord[1].is_finite()
}

/// Rough check whether a coordinate lies within Greater DKI Jakarta bounds.
pub fn is_coord_in_jakarta_bounds(coord: Coord) -> bool {
    if !is_finite_coord(coord) {
        return false;
    }
    let [lng, lat] = coord;
    (JAKARTA_MIN_LNG..=JAKARTA_MAX_LNG).contains(&lng)
        && (JAKARTA_MIN_LAT..=JAKARTA_MAX_LAT).contains(&lat)
}

/// Great-circle distance in meters between two `[lng, lat]` coordinates.
pub fn haversine_meters(a: Coord, b: Coord) -> f64 {
    if !is_finite_coord(a) || !is_finite_coord(b) {
        return f64::INFINITY;
    }
    let d_lat = (b[1] - a[1]) * TO_RAD;
    let d_lng = (b[0] - a[0]) * TO_RAD;
    let lat1 = a[1] * TO_RAD;
    let lat2 = b[1] * TO_RAD;

    let sin_d_lat = (d_lat / 2.0).sin();
    let sin_d_lng = (d_lng / 2.0).sin();
    let h = sin_d_lat * sin_d_lat + lat1.cos() * lat2.cos() * sin_d_lng * sin_d_lng;

    2.0 * EARTH_RADIUS_M * h.max(0.0).sqrt().min(1.0).asin()
}

/// Total distance in meters along a polyline.
pub fn polyline_length_meters(coords: &[Coord]) -> f64 {
    coords
        .windows(2)
        .map(|w| haversine_meters(w[0], w[1]))
        .sum()
}

/// Linearly interpolate points between two coordinates.
pub fn interpolate_line(a: Coord, b: Coord, steps: usize) -> Vec<Coord> {
    let count = steps.max(1);
    let mut out = Vec::with_capacity(count + 1);
    for i in 0..=count {
        let t = (i as f64) / (count as f64);
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
    out
}

/// Find the index of the vertex closest to a given coordinate.
pub fn find_nearest_vertex_index(coords: &[Coord], target: Coord) -> usize {
    let mut best_idx = 0usize;
    let mut best_dist = f64::INFINITY;
    for (i, &c) in coords.iter().enumerate() {
        let d = haversine_meters(c, target);
        if d < best_dist {
            best_dist = d;
            best_idx = i;
        }
    }
    best_idx
}

/// Project target onto closest segment of a polyline.
pub fn closest_point_on_polyline(target: Coord, coords: &[Coord]) -> PolylineProjection {
    if coords.is_empty() {
        return PolylineProjection {
            segment_index: 0,
            t: 0.0,
            point: target,
            distance_meters: f64::INFINITY,
        };
    }
    if coords.len() == 1 {
        return PolylineProjection {
            segment_index: 0,
            t: 0.0,
            point: coords[0],
            distance_meters: haversine_meters(target, coords[0]),
        };
    }

    let mut best_seg = 0usize;
    let mut best_t = 0.0;
    let mut best_point = coords[0];
    let mut best_dist = f64::INFINITY;
    let cos_lat = (target[1] * TO_RAD).cos();

    for (i, w) in coords.windows(2).enumerate() {
        let a = w[0];
        let b = w[1];
        let ab_x = (b[0] - a[0]) * cos_lat;
        let ab_y = b[1] - a[1];
        let ap_x = (target[0] - a[0]) * cos_lat;
        let ap_y = target[1] - a[1];
        let ab_len_sq = ab_x * ab_x + ab_y * ab_y;
        let t = if ab_len_sq > 0.0 {
            ((ap_x * ab_x + ap_y * ab_y) / ab_len_sq).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let proj = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        let d = haversine_meters(target, proj);
        if d < best_dist {
            best_dist = d;
            best_seg = i;
            best_t = t;
            best_point = proj;
        }
    }

    PolylineProjection {
        segment_index: best_seg,
        t: best_t,
        point: best_point,
        distance_meters: best_dist,
    }
}

/// Slice a polyline between two coordinates.
/// - For linear paths, slices forward or backward cleanly depending on vertex order.
/// - For closed loops with `one_way: true`, always slices strictly forward (wrapping around index 0).
/// - For bidirectional closed loops (`is_loop: true, one_way: false`), picks the shorter arc.
pub fn slice_polyline_between_coords(
    coords: &[Coord],
    start_coord: Coord,
    end_coord: Coord,
    options: SliceOptions,
) -> SlicedPolyline {
    if coords.len() < 2 {
        let dist = haversine_meters(start_coord, end_coord);
        return SlicedPolyline {
            geometry: vec![start_coord, end_coord],
            distance_meters: round_meters_u32(dist),
        };
    }

    let is_duplicate_tail = options.is_loop
        && coords.len() > 2
        && coords
            .first()
            .zip(coords.last())
            .is_some_and(|(&first, &last)| haversine_meters(first, last) < 15.0);

    let ring = if is_duplicate_tail {
        &coords[..coords.len() - 1]
    } else {
        coords
    };
    let n = ring.len();

    let s_idx = find_nearest_vertex_index(ring, start_coord);
    let e_idx = find_nearest_vertex_index(ring, end_coord);

    if s_idx == e_idx {
        let dist = haversine_meters(start_coord, end_coord);
        return SlicedPolyline {
            geometry: vec![start_coord, end_coord],
            distance_meters: round_meters_u32(dist),
        };
    }

    let forward_path = || {
        let mut pts = Vec::new();
        let mut idx = s_idx;
        let mut guard = 0usize;
        while guard <= n {
            pts.push(ring[idx]);
            if idx == e_idx {
                break;
            }
            idx = (idx + 1) % n;
            guard += 1;
        }
        pts
    };

    let backward_path = || {
        let mut pts = Vec::new();
        let mut idx = s_idx;
        let mut guard = 0usize;
        while guard <= n {
            pts.push(ring[idx]);
            if idx == e_idx {
                break;
            }
            idx = (idx + n - 1) % n;
            guard += 1;
        }
        pts
    };

    let mut geometry = if options.is_loop {
        if options.one_way {
            forward_path()
        } else {
            let fwd = forward_path();
            let bwd = backward_path();
            if polyline_length_meters(&fwd) <= polyline_length_meters(&bwd) {
                fwd
            } else {
                bwd
            }
        }
    } else if s_idx < e_idx {
        ring[s_idx..=e_idx].to_vec()
    } else {
        let mut rev = ring[e_idx..=s_idx].to_vec();
        rev.reverse();
        rev
    };

    if !geometry.is_empty() {
        let mut snapped = Vec::with_capacity(geometry.len().max(2));
        snapped.push(start_coord);
        if geometry.len() > 2 {
            snapped.extend_from_slice(&geometry[1..geometry.len() - 1]);
        }
        snapped.push(end_coord);
        geometry = snapped;
    }

    let dist = polyline_length_meters(&geometry);
    SlicedPolyline {
        geometry,
        distance_meters: round_meters_u32(dist),
    }
}

pub fn round_meters_u32(meters: f64) -> u32 {
    if !meters.is_finite() || meters <= 0.0 {
        return 0;
    }
    meters.round().min(u32::MAX as f64) as u32
}

/// Round an IDR fare estimate to the nearest Rp500 for honest civic readability.
pub fn round_to_500(value: f64) -> u64 {
    if !value.is_finite() || value <= 0.0 {
        return 0;
    }
    let rounded = (value / 500.0).round() * 500.0;
    rounded.max(0.0).min(u64::MAX as f64) as u64
}

/// Format an IDR amount compactly (e.g. `14000 -> "Rp14k"`, `3500 -> "Rp3.5k"`, `0 -> "Rp0"`).
pub fn format_idr_short(amount: u64) -> String {
    if amount == 0 {
        return "Rp0".to_string();
    }
    if amount < 1000 {
        return format!("Rp{amount}");
    }
    if amount.is_multiple_of(1000) {
        return format!("Rp{}k", amount / 1000);
    }
    let tenths = ((amount as f64) / 100.0).round() as u64;
    format!("Rp{}.{}k", tenths / 10, tenths % 10)
}

/// Format a walking distance cleanly (e.g. `420 -> "420m"`, `1250 -> "1.3 km"`).
pub fn format_distance_short(meters: f64) -> String {
    if !meters.is_finite() || meters <= 0.0 {
        return "0m".to_string();
    }
    if meters < 1000.0 {
        return format!("{}m", meters.round() as u64);
    }
    // Match JS `toFixed(1)` half-up rounding on positive values (e.g. 1250m -> "1.3 km").
    let tenths = (meters / 100.0).round() as u64;
    format!("{}.{} km", tenths / 10, tenths % 10)
}

/// Estimate Jakarta walking duration range (minutes).
pub fn estimate_walk_minutes(distance_meters: f64, options: WalkOptions) -> [u32; 2] {
    if !distance_meters.is_finite() || distance_meters <= 15.0 {
        return [0, 1];
    }
    let road_meters = distance_meters * 1.18;
    let mut fast_mpm = 84.0; // ~5.0 km/h
    let mut slow_mpm = 70.0; // ~4.2 km/h
    if options.heavy_bags {
        fast_mpm *= 0.78;
        slow_mpm *= 0.72;
    }
    if options.raining || options.heavy_rain {
        fast_mpm *= 0.88;
        slow_mpm *= 0.82;
    }
    let min_t = (road_meters / fast_mpm).floor().max(1.0) as u32;
    let max_t = (road_meters / slow_mpm).ceil().max((min_t + 1) as f64) as u32;
    [min_t, max_t]
}

/// Estimate GoRide / GrabBike distance-based time & fare range.
pub fn estimate_ojol_moto(straight_meters: f64, options: OjolMotoOptions) -> OjolEstimate {
    let safe_m = if straight_meters.is_finite() && straight_meters > 0.0 {
        straight_meters
    } else {
        0.0
    };
    let road_meters = round_meters_u32((safe_m * 1.32).max(300.0));
    let km = (road_meters as f64) / 1000.0;

    let extra_km = (km - 3.5).max(0.0);
    let low_fare = round_to_500(9500.0 + extra_km * 2100.0);
    let night_bump = if options.after_hours { 3000.0 } else { 0.0 };
    let high_fare = round_to_500(13500.0 + extra_km * 3100.0 + night_bump);

    let pickup_low: u32 = if options.in_hurry { 2 } else { 3 };
    let pickup_high: u32 = if options.after_hours { 8 } else { 6 };
    let ride_low = ((km / 28.0) * 60.0).round().max(2.0) as u32;
    let ride_high = ((km / 18.0) * 60.0).round().max((ride_low + 2) as f64) as u32;

    OjolEstimate {
        distance_meters: road_meters,
        duration_min: [pickup_low + ride_low, pickup_high + ride_high],
        fare_idr: [low_fare, high_fare.max(low_fare + 3000)],
    }
}

/// Estimate GoCar / GrabCar distance-based time & fare range.
pub fn estimate_ojol_car(straight_meters: f64, options: OjolCarOptions) -> OjolEstimate {
    let safe_m = if straight_meters.is_finite() && straight_meters > 0.0 {
        straight_meters
    } else {
        0.0
    };
    let road_meters = round_meters_u32((safe_m * 1.36).max(400.0));
    let km = (road_meters as f64) / 1000.0;

    let extra_km = (km - 3.5).max(0.0);
    let is_heavy = options.heavy_rain;
    let is_light = options.raining && !is_heavy;
    let surge_mult = if is_heavy {
        1.25
    } else if is_light {
        1.12
    } else {
        1.0
    };
    let night_bump = if options.after_hours { 5000.0 } else { 0.0 };
    let low_fare = round_to_500((16000.0 + extra_km * 4300.0) * surge_mult);
    let high_fare = round_to_500((22000.0 + extra_km * 6200.0 + night_bump) * surge_mult);

    let pickup_low: u32 = if is_heavy {
        6
    } else if is_light {
        5
    } else {
        4
    };
    let pickup_high: u32 = if is_heavy {
        12
    } else if is_light {
        10
    } else if options.after_hours {
        9
    } else {
        8
    };
    let ride_low_spd = if is_heavy {
        18.0
    } else if is_light {
        21.0
    } else {
        24.0
    };
    let ride_high_spd = if is_heavy {
        11.0
    } else if is_light {
        12.5
    } else {
        14.0
    };
    let ride_low = ((km / ride_low_spd) * 60.0).round().max(3.0) as u32;
    let ride_high = ((km / ride_high_spd) * 60.0)
        .round()
        .max((ride_low + 3) as f64) as u32;

    OjolEstimate {
        distance_meters: road_meters,
        duration_min: [pickup_low + ride_low, pickup_high + ride_high],
        fare_idr: [low_fare, high_fare.max(low_fare + 5000)],
    }
}

/// Minimal RFC 3986 percent-encoder matching JavaScript `encodeURIComponent`.
pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if is_unreserved {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(hex_upper(byte >> 4));
            out.push(hex_upper(byte & 0x0f));
        }
    }
    out
}

fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

/// Build Gojek & Grab deep links with pickup and destination pre-filled.
pub fn build_ojol_deep_links(
    pickup_coord: Coord,
    pickup_label: &str,
    dest_coord: Coord,
    target_label: &str,
    is_car: bool,
) -> DeepLink {
    let [p_lng, p_lat] = pickup_coord;
    let [d_lng, d_lat] = dest_coord;
    let encoded_pickup = encode_uri_component(pickup_label);
    let encoded_dest = encode_uri_component(target_label);
    let gojek_service = if is_car { "gocar" } else { "goride" };
    let grab_taxi_type = if is_car { "justgrab" } else { "bike" };

    let gojek = format!(
        "gojek://{gojek_service}?pickup_lat={p_lat:.6}&pickup_lng={p_lng:.6}&pickup_name={encoded_pickup}&destination_lat={d_lat:.6}&destination_lng={d_lng:.6}&destination_name={encoded_dest}"
    );
    let grab = format!(
        "grab://open?screenType=BOOKING&pickUpLatitude={p_lat:.6}&pickUpLongitude={p_lng:.6}&pickUpName={encoded_pickup}&dropOffLatitude={d_lat:.6}&dropOffLongitude={d_lng:.6}&dropOffName={encoded_dest}&service={grab_taxi_type}"
    );

    DeepLink {
        gojek,
        grab,
        target_label: target_label.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn haversine_matches_known_jakarta_span() {
        let blok_m = [106.7981, -6.2445];
        let bundaran_hi = [106.8230, -6.1919];
        let d = haversine_meters(blok_m, bundaran_hi);
        assert!(d > 6200.0 && d < 6700.0, "got {d}");
    }

    #[test]
    fn jakarta_bounds_accepts_core_and_rejects_outside() {
        assert!(is_coord_in_jakarta_bounds([106.8230, -6.1919]));
        assert!(!is_coord_in_jakarta_bounds([107.6191, -6.9175])); // Bandung
        assert!(!is_coord_in_jakarta_bounds([f64::NAN, -6.19]));
        assert!(!is_coord_in_jakarta_bounds([106.82, f64::INFINITY]));
    }

    #[test]
    fn one_way_loop_slice_wraps_around_index_zero() {
        let ring: Vec<Coord> = vec![
            [106.80, -6.24],
            [106.81, -6.25],
            [106.82, -6.26],
            [106.81, -6.23],
            [106.80, -6.24],
        ];
        // From index 3 wrapping past index 0 to index 1 must take 3 vertices forward: 3 -> 0 -> 1
        let sliced = slice_polyline_between_coords(
            &ring,
            [106.81, -6.23],
            [106.81, -6.25],
            SliceOptions {
                is_loop: true,
                one_way: true,
            },
        );
        assert_eq!(sliced.geometry.len(), 3);
        assert_eq!(sliced.geometry[0], [106.81, -6.23]);
        assert_eq!(sliced.geometry[1], [106.80, -6.24]);
        assert_eq!(sliced.geometry[2], [106.81, -6.25]);
    }

    #[test]
    fn linear_slice_reverses_when_going_backward() {
        let line: Vec<Coord> = vec![[106.80, -6.24], [106.81, -6.22], [106.82, -6.20]];
        let sliced = slice_polyline_between_coords(
            &line,
            [106.82, -6.20],
            [106.80, -6.24],
            SliceOptions::default(),
        );
        assert_eq!(sliced.geometry.len(), 3);
        assert_eq!(sliced.geometry[0], [106.82, -6.20]);
        assert_eq!(sliced.geometry[2], [106.80, -6.24]);
    }

    #[test]
    fn formatting_and_deep_links_match_ts() {
        assert_eq!(format_idr_short(0), "Rp0");
        assert_eq!(format_idr_short(500), "Rp500");
        assert_eq!(format_idr_short(3500), "Rp3.5k");
        assert_eq!(format_idr_short(14000), "Rp14k");
        assert_eq!(format_distance_short(420.2), "420m");
        assert_eq!(format_distance_short(1250.0), "1.3 km");
        assert_eq!(round_to_500(10249.0), 10000);
        assert_eq!(round_to_500(10250.0), 10500);

        let dl = build_ojol_deep_links(
            [106.809, -6.261],
            "Kemang Village",
            [106.8208, -6.195],
            "Grand Indonesia",
            false,
        );
        assert_eq!(
            dl.gojek,
            "gojek://goride?pickup_lat=-6.261000&pickup_lng=106.809000&pickup_name=Kemang%20Village&destination_lat=-6.195000&destination_lng=106.820800&destination_name=Grand%20Indonesia"
        );
        assert_eq!(
            dl.grab,
            "grab://open?screenType=BOOKING&pickUpLatitude=-6.261000&pickUpLongitude=106.809000&pickUpName=Kemang%20Village&dropOffLatitude=-6.195000&dropOffLongitude=106.820800&dropOffName=Grand%20Indonesia&service=bike"
        );
        assert_eq!(mode_color(TransitMode::Lrt), "#7C3AED");
    }

    #[test]
    fn estimators_never_panic_on_edge_inputs() {
        assert_eq!(estimate_walk_minutes(0.0, WalkOptions::default()), [0, 1]);
        assert_eq!(
            estimate_walk_minutes(f64::NAN, WalkOptions::default()),
            [0, 1]
        );
        let moto = estimate_ojol_moto(
            2000.0,
            OjolMotoOptions {
                in_hurry: true,
                after_hours: false,
            },
        );
        assert!(moto.fare_idr[1] >= moto.fare_idr[0] + 3000);
        let car_dry = estimate_ojol_car(
            5000.0,
            OjolCarOptions {
                raining: false,
                heavy_rain: false,
                after_hours: false,
            },
        );
        let car_light = estimate_ojol_car(
            5000.0,
            OjolCarOptions {
                raining: true,
                heavy_rain: false,
                after_hours: false,
            },
        );
        let car_heavy = estimate_ojol_car(
            5000.0,
            OjolCarOptions {
                raining: true,
                heavy_rain: true,
                after_hours: true,
            },
        );
        assert!(car_heavy.fare_idr[1] >= car_heavy.fare_idr[0] + 5000);
        assert!(car_light.fare_idr[0] > car_dry.fare_idr[0]);
        assert!(car_heavy.fare_idr[0] > car_light.fare_idr[0]);
        assert!(car_light.duration_min[0] >= car_dry.duration_min[0]);
        assert!(car_heavy.duration_min[1] >= car_light.duration_min[1]);
        assert_eq!(
            estimate_ojol_car(
                5000.0,
                OjolCarOptions {
                    raining: false,
                    heavy_rain: true,
                    after_hours: true,
                },
            ),
            car_heavy
        );
        assert_eq!(
            estimate_walk_minutes(
                1000.0,
                WalkOptions {
                    heavy_bags: false,
                    raining: false,
                    heavy_rain: true,
                },
            ),
            estimate_walk_minutes(
                1000.0,
                WalkOptions {
                    heavy_bags: false,
                    raining: true,
                    heavy_rain: false,
                },
            )
        );
    }

    #[test]
    fn estimate_ojol_car_raining_without_heavy_defaults_to_light() {
        let dry = estimate_ojol_car(5000.0, OjolCarOptions::default());
        let raining_default = estimate_ojol_car(
            5000.0,
            OjolCarOptions {
                raining: true,
                ..OjolCarOptions::default()
            },
        );
        let heavy = estimate_ojol_car(
            5000.0,
            OjolCarOptions {
                raining: true,
                heavy_rain: true,
                after_hours: false,
            },
        );
        // 5000 * 1.36 = 6800m -> extra_km = 3.3 -> dry base low = 16000 + 3.3*4300 = 30190
        assert_eq!(dry.fare_idr[0], 30000);
        // Light rain applies 1.12x surge (33812.8 -> 34000) and pickup_low = 5
        assert_eq!(raining_default.fare_idr[0], 34000);
        assert!(raining_default.fare_idr[0] > dry.fare_idr[0]);
        assert!(heavy.fare_idr[0] > raining_default.fare_idr[0]);
        assert!(raining_default.duration_min[0] > dry.duration_min[0]);
        assert!(heavy.duration_min[0] > raining_default.duration_min[0]);
    }

    #[test]
    fn polyline_projection_handles_empty_and_single() {
        let empty = closest_point_on_polyline([106.82, -6.19], &[]);
        assert!(empty.distance_meters.is_infinite());
        let single = closest_point_on_polyline([106.82, -6.19], &[[106.82, -6.19]]);
        assert_eq!(single.distance_meters, 0.0);
    }
}
