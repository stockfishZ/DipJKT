use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::data::{normalize_kecamatan_name, DataError, KecamatanData};
use crate::geo::haversine_meters;
use crate::live_context::{nearest_jakarta_region_id, pick_region_slot};
use crate::models::{
    ConditionId, Coord, DipmlLegInfo, DipmlRouteSummary, DipmlSourceLabel, FloodSeverity,
    FloodZone, JakartaRegionId, RegionWeather, RouteLeg, RouteRequest, TrafficConfidence,
    TrafficLevel, TransitLine, TransitMode, WeatherAlert, WeatherAlertSeverity, WeatherOverride,
    WeatherOverrideSource, WeatherSource, MAX_WEATHER_OVERRIDES_PER_REQUEST,
};
use crate::router::{now_unix_ms, parse_iso_utc_ms};

/// Canonical DipML constants — keep 100% identical to `src/engine/dipml.ts`.
pub const DIPML_MIN_MULTIPLIER: f64 = 1.0;
pub const DIPML_MAX_MULTIPLIER: f64 = 2.8;

pub const MODE_SENS_RAIL: f64 = 0.0;
pub const MODE_SENS_BRT: f64 = 0.45;
pub const MODE_SENS_CROSS: f64 = 0.85;
pub const MODE_SENS_FEEDER: f64 = 0.85;
pub const MODE_SENS_MIKROTRANS: f64 = 1.0;
pub const MODE_SENS_OJOL_CAR: f64 = 1.0;
pub const MODE_SENS_OJOL_MOTO: f64 = 0.55;
pub const MODE_SENS_WALK: f64 = 0.0;

pub const TILT_OFFICE_WEEKEND: f64 = 0.86;
pub const TILT_HANGOUT_WEEKEND: f64 = 1.22;
pub const TILT_HANGOUT_NIGHT: f64 = 1.18;
pub const TILT_BALANCED: f64 = 1.0;

pub const RAIN_BOOST_HEAVY_BRT: f64 = 0.12;
pub const RAIN_BOOST_HEAVY_SURFACE: f64 = 0.22;
pub const RAIN_BOOST_HEAVY_CAR: f64 = 0.20;
pub const RAIN_BOOST_HEAVY_MOTO: f64 = 0.25;

pub const RAIN_BOOST_LIGHT_BRT: f64 = 0.06;
pub const RAIN_BOOST_LIGHT_SURFACE: f64 = 0.12;
pub const RAIN_BOOST_LIGHT_CAR: f64 = 0.10;
pub const RAIN_BOOST_LIGHT_MOTO: f64 = 0.12;

pub const GANJIL_GENAP_SCORE_RISK: f64 = 0.08;
pub const CFD_ADDED_MINUTES_OJOL: u32 = 15;
pub const CFD_ADDED_MINUTES_TJ: u32 = 6;
pub const CFD_OJOL_SCORE_PENALTY: f64 = 8.0;
pub const STORM_ALERT_EXPOSED_PENALTY: f64 = 6.0;

pub const LEVEL_MODERATE_THRESHOLD: f64 = 1.15;
pub const LEVEL_HEAVY_THRESHOLD: f64 = 1.40;
pub const LEVEL_SEVERE_THRESHOLD: f64 = 1.75;

pub const HIGH_SPREAD_HEAVY: f64 = 1.05;
pub const HIGH_SPREAD_SEVERE: f64 = 1.10;
pub const RAIL_IMMUNE_DISTANCE_SHARE: f64 = 0.60;
pub const FLOOD_RADIUS_BUFFER_KM: f64 = 0.2;

pub const DAY_SHORT_NAMES: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const WIB_OFFSET_SECS: u64 = 7 * 3600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DipmlZone {
    Center,
    Metro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DipmlProfile {
    Office,
    Balanced,
    Hangout,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlSource {
    pub id: String,
    pub name: String,
    pub note: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlPeriod {
    pub id: String,
    pub label: String,
    pub start_hour: u8,
    pub end_hour: u8,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlZoneCurve {
    pub day_hour_multiplier: Vec<Vec<f64>>,
    pub baseline_delay_factor: Vec<Vec<f64>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlCityCurve {
    pub center: DipmlZoneCurve,
    pub metro: DipmlZoneCurve,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlLineProfile {
    pub zone: DipmlZone,
    pub profile: DipmlProfile,
    pub coverage_pct_50m: f64,
    pub coverage_pct_100m: f64,
    pub confidence: TrafficConfidence,
    pub delay_factor_by_period: Vec<f64>,
    pub jf_mean_by_period: Vec<f64>,
    pub sample_segments: u32,
    pub is_ganjil_genap: bool,
    pub is_cfd_corridor: bool,
    pub top_roads: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DipmlGridCell {
    pub d: Vec<f64>,
    pub j: Vec<f64>,
    pub z: String,
    pub n: u32,
    pub gg: bool,
    pub cfd: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlGrid {
    pub cell_size_deg: f64,
    pub min_lng: f64,
    pub max_lng: f64,
    pub min_lat: f64,
    pub max_lat: f64,
    pub cells: HashMap<String, DipmlGridCell>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlBoundingBox {
    pub min_lng: f64,
    pub max_lng: f64,
    pub min_lat: f64,
    pub max_lat: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlTraffic {
    pub version: String,
    pub generated_at: String,
    pub sources: Vec<DipmlSource>,
    pub periods: Vec<DipmlPeriod>,
    pub city_curve: DipmlCityCurve,
    pub lines: HashMap<String, DipmlLineProfile>,
    pub grid: DipmlGrid,
    pub ganjil_genap_roads: Vec<String>,
    pub cfd_box: DipmlBoundingBox,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RainTier {
    None,
    Light,
    Heavy,
}

#[derive(Debug, Clone)]
pub struct DipmlContext {
    pub day_of_week: usize, // 0=Mon..6=Sun (WIB)
    pub hour: f64,          // 0..23.99 (rounded 2dp, WIB)
    pub hour_index: usize,  // 0..23
    pub period_index: usize,
    pub has_custom_departure_hour: bool,
    pub user_raining: bool,
    pub apply_wet_road_delays: bool,
    pub rain_tier: RainTier,
    pub global_rain_tier: RainTier,
    pub live_weather_used: bool,
    pub flood_zones: Vec<FloodZone>,
    pub regions: Option<BTreeMap<JakartaRegionId, RegionWeather>>,
    pub kecamatan_weather: Option<BTreeMap<String, RegionWeather>>,
    pub weather_overrides: BTreeMap<String, WeatherOverride>,
    pub kecamatan_data: Arc<KecamatanData>,
    pub has_per_location_weather: bool,
    pub alerts: Vec<WeatherAlert>,
}

#[derive(Debug, Clone)]
pub struct LegDipmlResult {
    pub duration_min: [u32; 2],
    pub dipml: DipmlLegInfo,
}

#[derive(Debug, Clone)]
pub struct RouteDipmlResult {
    pub summary: DipmlRouteSummary,
    pub score_penalty: f64,
}

impl DipmlTraffic {
    pub fn load_from_dir(data_dir: &Path) -> Result<Self, DataError> {
        let path = data_dir.join("dipml_traffic.json");
        let raw = fs::read_to_string(&path).map_err(|source| DataError::Io {
            path: path.display().to_string(),
            source,
        })?;
        let dataset: Self = serde_json::from_str(&raw).map_err(|source| DataError::Parse {
            path: path.display().to_string(),
            source,
        })?;
        dataset.validate()?;
        Ok(dataset)
    }

    pub fn validate(&self) -> Result<(), DataError> {
        let mut issues = Vec::new();
        if self.periods.len() != 8 {
            issues.push(format!("expected 8 periods, found {}", self.periods.len()));
        }
        for (name, curve) in [
            ("center", &self.city_curve.center),
            ("metro", &self.city_curve.metro),
        ] {
            if curve.day_hour_multiplier.len() != 7
                || curve.day_hour_multiplier.iter().any(|row| row.len() != 24)
            {
                issues.push(format!(
                    "cityCurve.{name}.dayHourMultiplier must be 7x24 matrix"
                ));
            }
            if curve.baseline_delay_factor.len() != 7
                || curve
                    .baseline_delay_factor
                    .iter()
                    .any(|row| row.len() != 24)
            {
                issues.push(format!(
                    "cityCurve.{name}.baselineDelayFactor must be 7x24 matrix"
                ));
            }
        }
        if !self.grid.cell_size_deg.is_finite() || self.grid.cell_size_deg <= 0.0 {
            issues.push("grid.cellSizeDeg must be finite and positive".to_string());
        }
        for (id, lp) in &self.lines {
            if lp.delay_factor_by_period.len() != 8 || lp.jf_mean_by_period.len() != 8 {
                issues.push(format!("line '{id}' must have 8 period entries"));
            }
            if lp.delay_factor_by_period.iter().any(|v| !v.is_finite())
                || lp.jf_mean_by_period.iter().any(|v| !v.is_finite())
            {
                issues.push(format!("line '{id}' contains non-finite traffic values"));
            }
        }
        for (key, cell) in &self.grid.cells {
            if cell.d.len() != 8 || cell.j.len() != 8 {
                issues.push(format!("grid cell '{key}' must have 8 period entries"));
            }
            if cell.d.iter().any(|v| !v.is_finite()) || cell.j.iter().any(|v| !v.is_finite()) {
                issues.push(format!("grid cell '{key}' contains non-finite values"));
            }
        }
        if issues.is_empty() {
            Ok(())
        } else {
            Err(DataError::Validation(issues))
        }
    }

    /// Minimal neutral dataset (1.0× multipliers everywhere) for synthetic router unit tests.
    pub fn neutral() -> Self {
        let ones_7x24 = vec![vec![1.0; 24]; 7];
        Self {
            version: "test-neutral".to_string(),
            generated_at: "1970-01-01T00:00:00Z".to_string(),
            sources: Vec::new(),
            periods: (0..8)
                .map(|i| DipmlPeriod {
                    id: format!("p{i}"),
                    label: format!("P{i}"),
                    start_hour: 0,
                    end_hour: 24,
                })
                .collect(),
            city_curve: DipmlCityCurve {
                center: DipmlZoneCurve {
                    day_hour_multiplier: ones_7x24.clone(),
                    baseline_delay_factor: ones_7x24.clone(),
                },
                metro: DipmlZoneCurve {
                    day_hour_multiplier: ones_7x24.clone(),
                    baseline_delay_factor: ones_7x24,
                },
            },
            lines: HashMap::new(),
            grid: DipmlGrid {
                cell_size_deg: 0.015,
                min_lng: 106.66,
                max_lng: 107.02,
                min_lat: -6.42,
                max_lat: -6.05,
                cells: HashMap::new(),
            },
            ganjil_genap_roads: Vec::new(),
            cfd_box: DipmlBoundingBox {
                min_lng: 106.805,
                max_lng: 106.835,
                min_lat: -6.235,
                max_lat: -6.178,
            },
        }
    }

    pub fn city_multiplier(&self, zone: DipmlZone, ctx: &DipmlContext) -> f64 {
        let curve = match zone {
            DipmlZone::Center => &self.city_curve.center,
            DipmlZone::Metro => &self.city_curve.metro,
        };
        curve
            .day_hour_multiplier
            .get(ctx.day_of_week)
            .and_then(|row| row.get(ctx.hour_index))
            .copied()
            .unwrap_or(1.0)
    }

    pub fn city_baseline_delay(&self, zone: DipmlZone, ctx: &DipmlContext) -> f64 {
        let curve = match zone {
            DipmlZone::Center => &self.city_curve.center,
            DipmlZone::Metro => &self.city_curve.metro,
        };
        curve
            .baseline_delay_factor
            .get(ctx.day_of_week)
            .and_then(|row| row.get(ctx.hour_index))
            .copied()
            .unwrap_or(1.0)
    }

    pub fn is_in_cfd_box(&self, coord: Coord) -> bool {
        let b = &self.cfd_box;
        coord[0] >= b.min_lng
            && coord[0] <= b.max_lng
            && coord[1] >= b.min_lat
            && coord[1] <= b.max_lat
    }

    fn lookup_grid_cell(&self, coord: Coord) -> Option<&DipmlGridCell> {
        let g = &self.grid;
        let ix = ((coord[0] - g.min_lng) / g.cell_size_deg).floor() as i32;
        let iy = ((coord[1] - g.min_lat) / g.cell_size_deg).floor() as i32;
        g.cells.get(&format!("{ix}_{iy}"))
    }

    /// Lightweight road traffic multiplier for Dijkstra edge weights in `search_graph`.
    pub fn get_line_traffic_multiplier(
        &self,
        line: &TransitLine,
        ctx: &DipmlContext,
        edge_mid_coord: Option<Coord>,
    ) -> f64 {
        if is_rail_mode(line.mode) || line.mode == TransitMode::Walk {
            return 1.0;
        }

        let tilted = if let Some(profile) = self.lines.get(&line.id) {
            let curve = self.city_multiplier(profile.zone, ctx);
            let tilt = profile_tilt_factor(profile.profile, ctx.day_of_week, ctx.hour);
            let period_delay = profile
                .delay_factor_by_period
                .get(ctx.period_index)
                .copied()
                .unwrap_or(1.0);
            clamp_f64(
                period_delay * curve * tilt,
                DIPML_MIN_MULTIPLIER,
                DIPML_MAX_MULTIPLIER,
            )
        } else {
            clamp_f64(
                self.city_baseline_delay(DipmlZone::Metro, ctx),
                DIPML_MIN_MULTIPLIER,
                DIPML_MAX_MULTIPLIER,
            )
        };

        let mut effective_rain_tier = ctx.rain_tier;
        if !ctx.user_raining && ctx.has_per_location_weather {
            if let Some(mid) = edge_mid_coord {
                effective_rain_tier = resolve_point_weather(mid[1], mid[0], ctx)
                    .map(|pw| region_rain_tier(&pw.weather))
                    .unwrap_or(RainTier::None);
            }
        }

        let sensitivity = mode_traffic_sensitivity(line.mode, line.tier.as_deref());
        let mut mult = 1.0 + sensitivity * (tilted - 1.0);
        let rain_boost = if ctx.apply_wet_road_delays || ctx.user_raining {
            rain_boost_for_mode(line.mode, line.tier.as_deref(), effective_rain_tier)
        } else {
            0.0
        };
        if rain_boost > 0.0 {
            mult = clamp_f64(
                mult * (1.0 + rain_boost),
                DIPML_MIN_MULTIPLIER,
                DIPML_MAX_MULTIPLIER,
            );
        }
        mult
    }

    /// Evaluate full DipML metadata + adjusted ride duration for a single materialized leg.
    #[allow(clippy::too_many_arguments)]
    pub fn evaluate_leg_dipml(
        &self,
        mode: TransitMode,
        line_id: Option<&str>,
        geometry: &[Coord],
        line: Option<&TransitLine>,
        ctx: &DipmlContext,
        base_ride_low: u32,
        base_ride_high: u32,
        pickup_low: u32,
        pickup_high: u32,
    ) -> LegDipmlResult {
        let leg_weather = resolve_leg_weather(geometry, ctx);

        if mode == TransitMode::Walk {
            let mut dipml = DipmlLegInfo {
                multiplier: 1.0,
                added_minutes: 0,
                jam_factor: 0.0,
                level: TrafficLevel::Clear,
                confidence: TrafficConfidence::RailImmune,
                coverage_pct: 100.0,
                is_ganjil_genap_active: false,
                is_cfd_active: false,
                flood_severity: None,
                notes: Vec::new(),
                region_id: None,
                region_label: None,
                kecamatan_id: None,
                kecamatan_name: None,
                weather_condition: None,
                weather_code: None,
                temp_c: None,
                leg_raining: None,
                leg_heavy_rain: None,
                weather_source: None,
                storm_alert: None,
            };
            apply_leg_weather_and_alert(&mut dipml, geometry, ctx, leg_weather.as_ref());
            return LegDipmlResult {
                duration_min: [base_ride_low + pickup_low, base_ride_high + pickup_high],
                dipml,
            };
        }

        if is_rail_mode(mode) {
            let mut dipml = DipmlLegInfo {
                multiplier: 1.0,
                added_minutes: 0,
                jam_factor: 0.0,
                level: TrafficLevel::Clear,
                confidence: TrafficConfidence::RailImmune,
                coverage_pct: 100.0,
                is_ganjil_genap_active: false,
                is_cfd_active: false,
                flood_severity: None,
                notes: vec!["Rail avoids surface traffic".to_string()],
                region_id: None,
                region_label: None,
                kecamatan_id: None,
                kecamatan_name: None,
                weather_condition: None,
                weather_code: None,
                temp_c: None,
                leg_raining: None,
                leg_heavy_rain: None,
                weather_source: None,
                storm_alert: None,
            };
            apply_leg_weather_and_alert(&mut dipml, geometry, ctx, leg_weather.as_ref());
            return LegDipmlResult {
                duration_min: [base_ride_low + pickup_low, base_ride_high + pickup_high],
                dipml,
            };
        }

        let mut notes = Vec::new();
        let road_mult: f64;
        let base_jf: f64;
        let confidence: TrafficConfidence;
        let coverage_pct: f64;
        let mut touches_gg = false;
        let mut touches_cfd = false;

        if matches!(mode, TransitMode::OjolCar | TransitMode::OjolMoto) {
            let samples = sample_geometry_points(geometry, 5);
            let mut sum_delay = 0.0;
            let mut sum_jf = 0.0;
            let mut matched_count = 0usize;
            let mut well_sampled_count = 0usize;

            for &pt in &samples {
                if self.is_in_cfd_box(pt) {
                    touches_cfd = true;
                    touches_gg = true;
                }
                if let Some(cell) = self.lookup_grid_cell(pt) {
                    let zone = if cell.z == "c" {
                        DipmlZone::Center
                    } else {
                        DipmlZone::Metro
                    };
                    let curve = self.city_multiplier(zone, ctx);
                    let cell_delay = clamp_f64(
                        cell.d.get(ctx.period_index).copied().unwrap_or(1.0) * curve,
                        DIPML_MIN_MULTIPLIER,
                        DIPML_MAX_MULTIPLIER,
                    );
                    let cell_jf = clamp_f64(
                        cell.j.get(ctx.period_index).copied().unwrap_or(0.0) * curve,
                        0.0,
                        10.0,
                    );
                    sum_delay += cell_delay;
                    sum_jf += cell_jf;
                    matched_count += 1;
                    if cell.n >= 2 {
                        well_sampled_count += 1;
                    }
                    if cell.gg {
                        touches_gg = true;
                    }
                    if cell.cfd {
                        touches_cfd = true;
                    }
                } else {
                    let base_delay = clamp_f64(
                        self.city_baseline_delay(DipmlZone::Metro, ctx),
                        DIPML_MIN_MULTIPLIER,
                        DIPML_MAX_MULTIPLIER,
                    );
                    sum_delay += base_delay;
                    sum_jf += clamp_f64((base_delay - 1.0) * 6.0, 0.0, 10.0);
                }
            }

            let count = samples.len().max(1);
            road_mult = sum_delay / (count as f64);
            base_jf = sum_jf / (count as f64);
            coverage_pct = round1((matched_count as f64 / count as f64) * 100.0);
            let needed_well = ((count as f64) * 0.6).ceil() as usize;
            confidence = if matched_count == count && well_sampled_count >= needed_well {
                TrafficConfidence::RoadData
            } else if matched_count > 0 {
                TrafficConfidence::PartialRoad
            } else {
                TrafficConfidence::AreaEstimate
            };
        } else {
            if let Some(lp) = line_id.and_then(|id| self.lines.get(id)) {
                let curve = self.city_multiplier(lp.zone, ctx);
                let tilt = profile_tilt_factor(lp.profile, ctx.day_of_week, ctx.hour);
                let period_delay = lp
                    .delay_factor_by_period
                    .get(ctx.period_index)
                    .copied()
                    .unwrap_or(1.0);
                let period_jf = lp
                    .jf_mean_by_period
                    .get(ctx.period_index)
                    .copied()
                    .unwrap_or(0.0);
                road_mult = clamp_f64(
                    period_delay * curve * tilt,
                    DIPML_MIN_MULTIPLIER,
                    DIPML_MAX_MULTIPLIER,
                );
                base_jf = clamp_f64(period_jf * curve * tilt, 0.0, 10.0);
                confidence = lp.confidence;
                coverage_pct = round1(lp.coverage_pct_100m);
                touches_cfd = lp.is_cfd_corridor;
            } else {
                road_mult = clamp_f64(
                    self.city_baseline_delay(DipmlZone::Metro, ctx),
                    DIPML_MIN_MULTIPLIER,
                    DIPML_MAX_MULTIPLIER,
                );
                base_jf = clamp_f64((road_mult - 1.0) * 6.0, 0.0, 10.0);
                confidence = TrafficConfidence::AreaEstimate;
                coverage_pct = 0.0;
            }
            if !touches_cfd
                && sample_geometry_points(geometry, 9)
                    .iter()
                    .any(|&pt| self.is_in_cfd_box(pt))
            {
                touches_cfd = true;
            }
        }

        let (effective_rain_tier, effective_weather_source) =
            match (!ctx.user_raining, leg_weather.as_ref()) {
                (true, Some(lw)) => (lw.rain_tier, Some(lw.source)),
                _ => (
                    ctx.rain_tier,
                    ctx.live_weather_used.then_some(WeatherSource::Bmkg),
                ),
            };

        let tier = line.and_then(|l| l.tier.as_deref());
        let sensitivity = mode_traffic_sensitivity(mode, tier);
        let mut mult = 1.0 + sensitivity * (road_mult - 1.0);
        let mut jf = base_jf * sensitivity;

        let rain_boost = if ctx.apply_wet_road_delays || ctx.user_raining {
            rain_boost_for_mode(mode, tier, effective_rain_tier)
        } else {
            0.0
        };
        if rain_boost > 0.0 {
            mult = clamp_f64(
                mult * (1.0 + rain_boost),
                DIPML_MIN_MULTIPLIER,
                DIPML_MAX_MULTIPLIER,
            );
            jf = clamp_f64(jf * (1.0 + rain_boost), 0.0, 10.0);
            let note = match (effective_rain_tier, effective_weather_source) {
                (RainTier::Heavy, Some(WeatherSource::UserVote)) => "Heavy rain slowdown (you)",
                (RainTier::Heavy, Some(WeatherSource::Bmkg)) => "Live heavy rain slowdown (BMKG)",
                (RainTier::Heavy, None) => "Rain slowdown applied",
                (RainTier::Light, Some(WeatherSource::UserVote)) => "Light rain slowdown (you)",
                (RainTier::Light, Some(WeatherSource::Bmkg)) => "Live rain slowdown (BMKG)",
                (RainTier::Light, None) => "Rain slowdown applied",
                (RainTier::None, _) => "",
            };
            if !note.is_empty() {
                notes.push(note.to_string());
            }
        }

        let multiplier = round2(clamp_f64(mult, DIPML_MIN_MULTIPLIER, DIPML_MAX_MULTIPLIER));
        let jam_factor = round1(clamp_f64(jf, 0.0, 10.0));
        let level = traffic_level_for_multiplier(multiplier);

        let is_ganjil_genap_active = mode == TransitMode::OjolCar
            && touches_gg
            && is_ganjil_genap_hours(ctx.day_of_week, ctx.hour);
        if is_ganjil_genap_active {
            notes.push(
                "Odd-Even hours — GoCar/GrabCar may reroute or require matching plate".to_string(),
            );
        }

        let is_cfd_active = touches_cfd && is_cfd_hours(ctx.day_of_week, ctx.hour);
        let cfd_added = if is_cfd_active {
            notes.push("Sudirman–Thamrin Car Free Day (06:00–10:00)".to_string());
            if matches!(mode, TransitMode::OjolCar | TransitMode::OjolMoto) {
                CFD_ADDED_MINUTES_OJOL
            } else {
                CFD_ADDED_MINUTES_TJ
            }
        } else {
            0
        };

        let flood_severity = detect_flood_severity(geometry, &ctx.flood_zones);
        let flood_added = flood_severity.map(flood_added_minutes).unwrap_or(0);
        if let Some(sev) = flood_severity {
            if flood_added > 0 {
                notes.push(format!(
                    "{} flood zone near path (+{flood_added} min)",
                    capitalize_severity(sev)
                ));
            }
        }

        let (adj_low, adj_high, added_minutes) = apply_ride_multiplier(
            base_ride_low,
            base_ride_high,
            multiplier,
            level,
            cfd_added,
            flood_added,
        );

        let mut dipml = DipmlLegInfo {
            multiplier,
            added_minutes,
            jam_factor,
            level,
            confidence,
            coverage_pct,
            is_ganjil_genap_active,
            is_cfd_active,
            flood_severity,
            notes,
            region_id: None,
            region_label: None,
            kecamatan_id: None,
            kecamatan_name: None,
            weather_condition: None,
            weather_code: None,
            temp_c: None,
            leg_raining: None,
            leg_heavy_rain: None,
            weather_source: None,
            storm_alert: None,
        };
        apply_leg_weather_and_alert(&mut dipml, geometry, ctx, leg_weather.as_ref());

        LegDipmlResult {
            duration_min: [adj_low + pickup_low, adj_high + pickup_high],
            dipml,
        }
    }

    /// Build the route-level DipML summary and extra ranking penalty.
    pub fn summarize_route_dipml(
        &self,
        legs: &[RouteLeg],
        ctx: &DipmlContext,
        origin_coord: Option<Coord>,
        dest_coord: Option<Coord>,
    ) -> RouteDipmlResult {
        let mut non_walk_dist: u64 = 0;
        let mut rail_dist: u64 = 0;
        let mut weighted_mult_sum = 0.0;
        let mut weighted_dur_sum = 0.0;
        let mut added_minutes: u32 = 0;
        let mut ganjil_genap_affected = false;
        let mut cfd_affected = false;
        let mut max_flood: Option<FloodSeverity> = None;
        let mut max_flood_rank: i32 = -1;
        let mut gg_score_penalty = 0.0;
        let mut cfd_score_penalty = 0.0;
        let mut storm_score_penalty = 0.0;
        let mut route_storm_alert: Option<String> = None;
        let mut route_storm_rank: i32 = -1;
        let mut any_road_leg_region_rain = false;
        let mut dominant_rain_source: Option<WeatherSource> = None;
        let mut min_leg_rain_rank: i32 = i32::MAX;
        let mut max_leg_rain_rank: i32 = -1;

        let mut has_non_walk = false;
        let mut all_rail = true;
        let mut all_road_data = true;
        let mut all_area_estimate = true;

        for leg in legs {
            let Some(d) = leg.dipml.as_ref() else {
                continue;
            };
            added_minutes += d.added_minutes;
            if let Some(leg_rain) = d.leg_raining {
                let r = if d.leg_heavy_rain == Some(true) {
                    2
                } else if leg_rain {
                    1
                } else {
                    0
                };
                min_leg_rain_rank = min_leg_rain_rank.min(r);
                max_leg_rain_rank = max_leg_rain_rank.max(r);
            }
            if let Some(alert_label) = d.storm_alert.as_ref() {
                if matches!(leg.mode, TransitMode::Walk | TransitMode::OjolMoto) {
                    storm_score_penalty += STORM_ALERT_EXPOSED_PENALTY;
                }
                let rank = detect_storm_alert(&leg.geometry, &ctx.alerts, &ctx.kecamatan_data)
                    .map(|(_, r)| r)
                    .unwrap_or(1);
                if rank > route_storm_rank {
                    route_storm_rank = rank;
                    route_storm_alert = Some(alert_label.clone());
                }
            }
            if d.is_ganjil_genap_active {
                ganjil_genap_affected = true;
                let avg_leg_dur = ((leg.duration_min[0] + leg.duration_min[1]) as f64) / 2.0;
                gg_score_penalty += avg_leg_dur * GANJIL_GENAP_SCORE_RISK * 1.35;
            }
            if d.is_cfd_active {
                cfd_affected = true;
                if matches!(leg.mode, TransitMode::OjolCar | TransitMode::OjolMoto) {
                    cfd_score_penalty += CFD_OJOL_SCORE_PENALTY;
                }
            }
            if let Some(sev) = d.flood_severity {
                let r = flood_rank(sev);
                if r > max_flood_rank {
                    max_flood_rank = r;
                    max_flood = Some(sev);
                }
            }

            if leg.mode == TransitMode::Walk {
                continue;
            }
            has_non_walk = true;
            let avg_leg_dur = (((leg.duration_min[0] + leg.duration_min[1]) as f64) / 2.0).max(1.0);
            weighted_mult_sum += d.multiplier * avg_leg_dur;
            weighted_dur_sum += avg_leg_dur;
            non_walk_dist += leg.distance_meters as u64;

            if is_rail_mode(leg.mode) {
                rail_dist += leg.distance_meters as u64;
                all_road_data = false;
                all_area_estimate = false;
            } else {
                all_rail = false;
                if d.leg_raining == Some(true) {
                    any_road_leg_region_rain = true;
                    let src = d.weather_source.unwrap_or(WeatherSource::Bmkg);
                    dominant_rain_source = Some(match dominant_rain_source {
                        Some(prev)
                            if weather_source_priority(prev) >= weather_source_priority(src) =>
                        {
                            prev
                        }
                        _ => src,
                    });
                }
                match d.confidence {
                    TrafficConfidence::RoadData => {
                        all_area_estimate = false;
                    }
                    TrafficConfidence::AreaEstimate => {
                        all_road_data = false;
                    }
                    TrafficConfidence::PartialRoad | TrafficConfidence::RailImmune => {
                        all_road_data = false;
                        all_area_estimate = false;
                    }
                }
            }
        }

        let weighted_mult = if weighted_dur_sum > 0.0 {
            weighted_mult_sum / weighted_dur_sum
        } else {
            1.0
        };
        let overall_level = traffic_level_for_multiplier(weighted_mult);
        let rail_immune = has_non_walk
            && rail_dist > 0
            && (rail_dist as f64) / (non_walk_dist.max(1) as f64) >= RAIL_IMMUNE_DISTANCE_SHARE;

        let (confidence, source_label) = if !has_non_walk || all_rail {
            (TrafficConfidence::RailImmune, DipmlSourceLabel::RailImmune)
        } else if all_road_data {
            (TrafficConfidence::RoadData, DipmlSourceLabel::RoadData)
        } else if all_area_estimate {
            (
                TrafficConfidence::AreaEstimate,
                DipmlSourceLabel::AreaEstimate,
            )
        } else {
            (TrafficConfidence::PartialRoad, DipmlSourceLabel::Mixed)
        };

        let has_road_leg = has_non_walk && !all_rail;
        let rain_adjusted = has_road_leg
            && (ctx.user_raining
                || (ctx.apply_wet_road_delays
                    && if ctx.has_per_location_weather {
                        any_road_leg_region_rain
                    } else {
                        ctx.rain_tier != RainTier::None
                    }));
        let rain_source = if rain_adjusted && !ctx.user_raining {
            if ctx.has_per_location_weather {
                dominant_rain_source
            } else if ctx.live_weather_used {
                Some(WeatherSource::Bmkg)
            } else {
                None
            }
        } else {
            None
        };
        let live_weather_used = rain_adjusted && rain_source == Some(WeatherSource::Bmkg);

        let (
            start_region_id,
            end_region_id,
            start_kecamatan_id,
            start_kecamatan_name,
            end_kecamatan_id,
            end_kecamatan_name,
            weather_split,
        ) = if ctx.has_per_location_weather {
            let start_pw = origin_coord.and_then(|c| resolve_point_weather(c[1], c[0], ctx));
            let end_pw = dest_coord.and_then(|c| resolve_point_weather(c[1], c[0], ctx));
            let first_leg = legs.iter().find_map(|l| {
                let d = l.dipml.as_ref()?;
                d.region_id.map(|_| d)
            });
            let last_leg = legs.iter().rev().find_map(|l| {
                let d = l.dipml.as_ref()?;
                d.region_id.map(|_| d)
            });
            let s_id = start_pw
                .as_ref()
                .map(|p| p.kota_id)
                .or_else(|| first_leg.and_then(|d| d.region_id));
            let e_id = end_pw
                .as_ref()
                .map(|p| p.kota_id)
                .or_else(|| last_leg.and_then(|d| d.region_id));
            let s_kec_id = start_pw
                .as_ref()
                .and_then(|p| p.kecamatan_id.clone())
                .or_else(|| first_leg.and_then(|d| d.kecamatan_id.clone()));
            let s_kec_name = start_pw
                .as_ref()
                .and_then(|p| p.kecamatan_name.clone())
                .or_else(|| first_leg.and_then(|d| d.kecamatan_name.clone()));
            let e_kec_id = end_pw
                .as_ref()
                .and_then(|p| p.kecamatan_id.clone())
                .or_else(|| last_leg.and_then(|d| d.kecamatan_id.clone()));
            let e_kec_name = end_pw
                .as_ref()
                .and_then(|p| p.kecamatan_name.clone())
                .or_else(|| last_leg.and_then(|d| d.kecamatan_name.clone()));
            let start_rank = start_pw
                .as_ref()
                .map(|p| rain_tier_rank(region_rain_tier(&p.weather)))
                .unwrap_or(-1);
            let end_rank = end_pw
                .as_ref()
                .map(|p| rain_tier_rank(region_rain_tier(&p.weather)))
                .unwrap_or(-1);
            let endpoint_diff = start_rank >= 0 && end_rank >= 0 && start_rank != end_rank;
            let leg_diff = max_leg_rain_rank >= 0
                && min_leg_rain_rank <= 2
                && max_leg_rain_rank != min_leg_rain_rank;
            (
                s_id,
                e_id,
                s_kec_id,
                s_kec_name,
                e_kec_id,
                e_kec_name,
                Some(endpoint_diff || leg_diff),
            )
        } else {
            (None, None, None, None, None, None, None)
        };

        let city_base = self.city_baseline_delay(DipmlZone::Center, ctx);
        let day_label = DAY_SHORT_NAMES[ctx.day_of_week];
        let time_label = format_hour_label(ctx.hour);
        let mut highlights = Vec::new();

        if let Some(alert_label) = route_storm_alert.as_ref() {
            highlights.push(format!("Storm alert: {alert_label}"));
        }
        if let Some(sev @ (FloodSeverity::Severe | FloodSeverity::Moderate)) = max_flood {
            if highlights.len() < 2 {
                highlights.push(format!(
                    "{} flood zone on path (+{} min)",
                    capitalize_severity(sev),
                    flood_added_minutes(sev)
                ));
            }
        }
        if cfd_affected && highlights.len() < 2 {
            highlights.push("Car Free Day corridor (06:00–10:00)".to_string());
        }
        if rail_immune && city_base >= LEVEL_HEAVY_THRESHOLD && highlights.len() < 2 {
            highlights.push("Rail avoids surface jam".to_string());
        } else if matches!(overall_level, TrafficLevel::Heavy | TrafficLevel::Severe)
            && added_minutes > 0
            && highlights.len() < 2
        {
            highlights.push(format!(
                "{} {day_label} {time_label} traffic (+{added_minutes} min)",
                capitalize_level(overall_level)
            ));
        }
        if ganjil_genap_affected && highlights.len() < 2 {
            highlights.push("Odd-Even hours (GoCar/GrabCar)".to_string());
        }
        if rain_adjusted && highlights.len() < 2 {
            highlights.push(
                match rain_source {
                    Some(WeatherSource::UserVote) => "Rain (you)",
                    _ if live_weather_used => "Live BMKG rain adjustment",
                    _ => "Rain-adjusted road time",
                }
                .to_string(),
            );
        }

        let flood_penalty = max_flood.map(flood_score_penalty).unwrap_or(0.0);
        let score_penalty =
            gg_score_penalty + cfd_score_penalty + flood_penalty + storm_score_penalty;

        RouteDipmlResult {
            summary: DipmlRouteSummary {
                day_of_week: ctx.day_of_week as u8,
                departure_hour: ctx.hour,
                overall_level,
                confidence,
                added_minutes,
                rail_immune,
                ganjil_genap_affected,
                cfd_affected,
                flood_severity: max_flood,
                rain_adjusted,
                live_weather_used,
                rain_source,
                source_label,
                highlights,
                start_region_id,
                end_region_id,
                start_kecamatan_id,
                start_kecamatan_name,
                end_kecamatan_id,
                end_kecamatan_name,
                weather_split,
                storm_alert: route_storm_alert,
            },
            score_penalty,
        }
    }

    /// Check whether a road line intersects the Sudirman–Thamrin CFD box (for graph search cost).
    pub fn is_line_cfd_active(&self, line: &TransitLine, ctx: &DipmlContext) -> bool {
        if is_rail_mode(line.mode) || line.mode == TransitMode::Walk {
            return false;
        }
        if !is_cfd_hours(ctx.day_of_week, ctx.hour) {
            return false;
        }
        self.lines
            .get(&line.id)
            .is_some_and(|lp| lp.is_cfd_corridor)
    }

    /// Check whether a line's route polyline overlaps any active flood zone (for graph search cost).
    pub fn line_max_flood_penalty(&self, line: &TransitLine, ctx: &DipmlContext) -> f64 {
        if is_rail_mode(line.mode) || line.mode == TransitMode::Walk || ctx.flood_zones.is_empty() {
            return 0.0;
        }
        let Some(path) = line.paths.first().filter(|p| !p.is_empty()) else {
            return 0.0;
        };
        detect_flood_severity(path, &ctx.flood_zones)
            .map(flood_score_penalty)
            .unwrap_or(0.0)
    }
}

/// Current Jakarta local clock (UTC+7 / WIB), returning `(day_of_week: 0=Mon..6=Sun, hour: 0..23.99)`.
pub fn wib_now() -> (u8, f64) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    wib_from_unix_secs(secs)
}

/// Deterministic WIB clock conversion from Unix epoch seconds (1970-01-01 was Thursday = 3).
pub fn wib_from_unix_secs(unix_secs: u64) -> (u8, f64) {
    let shifted = unix_secs.saturating_add(WIB_OFFSET_SECS);
    let days = shifted / 86_400;
    let day_of_week = ((days + 3) % 7) as u8;
    let secs_of_day = shifted % 86_400;
    let hh = secs_of_day / 3600;
    let mm = (secs_of_day % 3600) / 60;
    let hour = round2((hh as f64) + (mm as f64) / 60.0);
    (day_of_week, hour)
}

/// Map WIB hour (0..23.99) to Zenodo v2 period index (0..7).
pub fn period_index_for_hour(hour: f64) -> usize {
    let h = hour.rem_euclid(24.0);
    if h < 6.0 {
        0 // night: 0-6
    } else if h < 9.0 {
        1 // morning_peak: 6-9
    } else if h < 12.0 {
        2 // morning_offpeak: 9-12
    } else if h < 14.0 {
        3 // lunch_hours: 12-14
    } else if h < 16.0 {
        4 // afternoon_offpeak: 14-16
    } else if h < 19.0 {
        5 // evening_peak: 16-19
    } else if h < 22.0 {
        6 // evening_offpeak: 19-22
    } else {
        7 // late_night: 22-24
    }
}

pub fn is_rail_mode(mode: TransitMode) -> bool {
    matches!(mode, TransitMode::Mrt | TransitMode::Lrt | TransitMode::Krl)
}

pub fn is_ganjil_genap_hours(day_of_week: usize, hour: f64) -> bool {
    if day_of_week > 4 {
        return false;
    }
    let h = hour.rem_euclid(24.0);
    (6.0..10.0).contains(&h) || (16.0..21.0).contains(&h)
}

pub fn is_cfd_hours(day_of_week: usize, hour: f64) -> bool {
    let h = hour.rem_euclid(24.0);
    day_of_week == 6 && (6.0..10.0).contains(&h)
}

pub fn traffic_level_for_multiplier(multiplier: f64) -> TrafficLevel {
    if multiplier >= LEVEL_SEVERE_THRESHOLD {
        TrafficLevel::Severe
    } else if multiplier >= LEVEL_HEAVY_THRESHOLD {
        TrafficLevel::Heavy
    } else if multiplier >= LEVEL_MODERATE_THRESHOLD {
        TrafficLevel::Moderate
    } else {
        TrafficLevel::Clear
    }
}

pub fn profile_tilt_factor(profile: DipmlProfile, day_of_week: usize, hour: f64) -> f64 {
    let h = hour.rem_euclid(24.0);
    let mut tilt = TILT_BALANCED;
    match profile {
        DipmlProfile::Office => {
            if day_of_week == 5 || day_of_week == 6 {
                tilt *= TILT_OFFICE_WEEKEND;
            }
        }
        DipmlProfile::Hangout => {
            if day_of_week == 5 || day_of_week == 6 {
                tilt *= TILT_HANGOUT_WEEKEND;
            }
            if (day_of_week == 4 && h >= 19.0) || (day_of_week == 5 && h >= 18.0) {
                tilt *= TILT_HANGOUT_NIGHT;
            }
        }
        DipmlProfile::Balanced => {}
    }
    tilt
}

pub fn mode_traffic_sensitivity(mode: TransitMode, tier: Option<&str>) -> f64 {
    if is_rail_mode(mode) {
        return MODE_SENS_RAIL;
    }
    match mode {
        TransitMode::Walk => MODE_SENS_WALK,
        TransitMode::Mikrotrans => MODE_SENS_MIKROTRANS,
        TransitMode::OjolCar => MODE_SENS_OJOL_CAR,
        TransitMode::OjolMoto => MODE_SENS_OJOL_MOTO,
        TransitMode::Tj => match tier {
            Some("brt") => MODE_SENS_BRT,
            Some("cross") => MODE_SENS_CROSS,
            _ => MODE_SENS_FEEDER,
        },
        TransitMode::Mrt | TransitMode::Lrt | TransitMode::Krl => MODE_SENS_RAIL,
    }
}

pub fn format_hour_label(hour: f64) -> String {
    let total_minutes = ((hour.rem_euclid(24.0) * 60.0).round() as i64).rem_euclid(1440);
    format!("{:02}:{:02}", total_minutes / 60, total_minutes % 60)
}

pub fn build_dipml_context(
    request: &RouteRequest,
    conditions: &HashSet<ConditionId>,
) -> DipmlContext {
    build_dipml_context_with_kecamatan(request, conditions, Arc::new(KecamatanData::empty()))
}

pub fn build_dipml_context_with_kecamatan(
    request: &RouteRequest,
    conditions: &HashSet<ConditionId>,
    kecamatan_data: Arc<KecamatanData>,
) -> DipmlContext {
    let now_ms = now_unix_ms();
    let (now_dow, now_hour) = wib_now();
    let day_of_week = match request.day_of_week {
        Some(raw) => raw.rem_euclid(7) as usize,
        None => now_dow as usize,
    };

    let has_custom_departure_hour = request.departure_hour.is_some_and(f64::is_finite);
    let raw_hour = if has_custom_departure_hour {
        request.departure_hour.unwrap_or(now_hour)
    } else {
        now_hour
    };
    let hour = round2(raw_hour.rem_euclid(24.0));
    let hour_index = (hour.floor() as usize).min(23);
    let period_index = period_index_for_hour(hour);

    let user_raining = conditions.contains(&ConditionId::Raining);
    let use_live = request.use_live_context.unwrap_or(true);
    let regions = if use_live {
        request.regions.clone().filter(|m| !m.is_empty())
    } else {
        None
    };
    let kecamatan_weather = if use_live {
        request.kecamatan_weather.clone().filter(|m| !m.is_empty())
    } else {
        None
    };

    // Weather overrides apply ONLY on live-hour trips (never clobber custom departure forecasts).
    // Explicit `user_vote` entries are decoupled from `use_live_context` ("Include rain delays").
    let mut weather_overrides = BTreeMap::new();
    if !has_custom_departure_hour {
        if let Some(raw_overrides) = request.weather_overrides.as_ref() {
            for (key, ov) in raw_overrides {
                if weather_overrides.len() >= MAX_WEATHER_OVERRIDES_PER_REQUEST {
                    break;
                }
                if ov.kecamatan_id != *key {
                    continue;
                }
                if !kecamatan_data.is_empty() && kecamatan_data.get_mainland(key).is_none() {
                    continue;
                }
                let Some(exp_ms) = parse_iso_utc_ms(&ov.expires_at) else {
                    continue;
                };
                if exp_ms <= now_ms {
                    continue;
                }
                weather_overrides.insert(key.clone(), ov.clone());
            }
        }
    }

    let has_per_location_weather =
        regions.is_some() || kecamatan_weather.is_some() || !weather_overrides.is_empty();
    // CAP storm alerts and PetaBencana flood zones are safety overlays: strictly decoupled
    // from `use_live_context === false` ("Include rain delays") and from `dry` weather votes.
    let alerts = request.alerts.clone().unwrap_or_default();
    let live_heavy_rain = use_live && request.live_heavy_rain.unwrap_or(false);
    let live_rain = use_live && request.live_rain.unwrap_or(false);

    let global_rain_tier = if user_raining {
        RainTier::None
    } else if live_heavy_rain {
        RainTier::Heavy
    } else if live_rain {
        RainTier::Light
    } else {
        RainTier::None
    };

    let (rain_tier, live_weather_used) = if user_raining {
        (RainTier::Heavy, false)
    } else if !has_per_location_weather {
        (global_rain_tier, global_rain_tier != RainTier::None)
    } else {
        (RainTier::None, false)
    };

    // Flood zones (PetaBencana standing water) are strictly decoupled from `use_live_context`
    // and from `dry` weather votes so standing water alerts are never silently suppressed.
    let flood_zones = request.flood_zones.clone().unwrap_or_default();

    DipmlContext {
        day_of_week,
        hour,
        hour_index,
        period_index,
        has_custom_departure_hour,
        user_raining,
        apply_wet_road_delays: use_live,
        rain_tier,
        global_rain_tier,
        live_weather_used,
        flood_zones,
        regions,
        kecamatan_weather,
        weather_overrides,
        kecamatan_data,
        has_per_location_weather,
        alerts,
    }
}

struct ResolvedPointWeather {
    kecamatan_id: Option<String>,
    kecamatan_name: Option<String>,
    kota_id: JakartaRegionId,
    from_exact_kecamatan: bool,
    source: WeatherSource,
    weather: RegionWeather,
}

struct LegWeatherMeta {
    region_id: JakartaRegionId,
    region_label: String,
    kecamatan_id: Option<String>,
    kecamatan_name: Option<String>,
    weather_condition: String,
    weather_code: Option<i32>,
    temp_c: Option<f64>,
    rain_tier: RainTier,
    leg_raining: bool,
    leg_heavy_rain: bool,
    source: WeatherSource,
}

fn weather_source_priority(src: WeatherSource) -> u8 {
    match src {
        WeatherSource::UserVote => 2,
        WeatherSource::Bmkg => 1,
    }
}

/// Resolve effective rain tier along a leg geometry (respecting precedence:
/// legacy `conditions.raining` -> `user_vote` -> BMKG -> `regions` -> global `liveRain`).
pub fn resolve_leg_rain_tier(geometry: &[Coord], ctx: &DipmlContext) -> RainTier {
    if ctx.user_raining {
        return RainTier::Heavy;
    }
    if ctx.has_per_location_weather {
        if let Some(lw) = resolve_leg_weather(geometry, ctx) {
            return lw.rain_tier;
        }
    }
    ctx.global_rain_tier
}

fn alert_severity_rank(sev: WeatherAlertSeverity) -> i32 {
    match sev {
        WeatherAlertSeverity::Severe => 3,
        WeatherAlertSeverity::Moderate => 2,
        WeatherAlertSeverity::Minor => 1,
    }
}

fn rain_tier_rank(tier: RainTier) -> i32 {
    match tier {
        RainTier::Heavy => 2,
        RainTier::Light => 1,
        RainTier::None => 0,
    }
}

fn region_rain_tier(region: &RegionWeather) -> RainTier {
    if region.is_heavy_rain {
        RainTier::Heavy
    } else if region.is_raining {
        RainTier::Light
    } else {
        RainTier::None
    }
}

fn resolve_point_weather(lat: f64, lng: f64, ctx: &DipmlContext) -> Option<ResolvedPointWeather> {
    if !ctx.has_per_location_weather {
        return None;
    }
    let kec = ctx.kecamatan_data.nearest_kecamatan(lat, lng, None);
    let kota_from_kec = kec.and_then(|k| k.kota_region_id());

    // Precedence 2: non-expired `user_vote` override (live hour only).
    if !ctx.has_custom_departure_hour {
        if let Some(k) = kec {
            if let Some(ov) = ctx.weather_overrides.get(&k.id) {
                let kota_id = kota_from_kec.unwrap_or(JakartaRegionId::Pusat);
                let base_rw = ctx
                    .kecamatan_weather
                    .as_ref()
                    .and_then(|m| m.get(&k.id))
                    .or_else(|| ctx.regions.as_ref().and_then(|m| m.get(&kota_id)));
                let weather = RegionWeather {
                    id: kota_id,
                    area_name: k.name.clone(),
                    lat: base_rw.map_or(k.lat, |b| b.lat),
                    lng: base_rw.map_or(k.lng, |b| b.lng),
                    condition: ov.condition.display_condition().to_string(),
                    weather_code: Some(ov.condition.weather_code()),
                    temp_c: base_rw.and_then(|b| b.temp_c),
                    humidity_pct: base_rw.and_then(|b| b.humidity_pct),
                    is_raining: ov.condition.is_raining(),
                    is_heavy_rain: ov.condition.is_heavy_rain(),
                    observed_at: Some(ov.voted_at.clone()),
                    slots: None,
                    kecamatan_id: Some(k.id.clone()),
                    kecamatan_name: Some(k.name.clone()),
                    kota: Some(kota_id),
                    adm4: Some(k.adm4.clone()),
                };
                let source = match ov.source {
                    WeatherOverrideSource::UserVote => WeatherSource::UserVote,
                };
                return Some(ResolvedPointWeather {
                    kecamatan_id: Some(k.id.clone()),
                    kecamatan_name: Some(k.name.clone()),
                    kota_id,
                    from_exact_kecamatan: true,
                    source,
                    weather,
                });
            }
        }
    }

    // Precedence 4: exact BMKG `kecamatanWeather[kecId]`.
    if let (Some(k), Some(map)) = (kec, ctx.kecamatan_weather.as_ref()) {
        if let Some(exact_base) = map.get(&k.id) {
            let weather = if ctx.has_custom_departure_hour {
                pick_region_slot(exact_base, ctx.hour)
            } else {
                exact_base.clone()
            };
            return Some(ResolvedPointWeather {
                kecamatan_id: Some(k.id.clone()),
                kecamatan_name: Some(k.name.clone()),
                kota_id: kota_from_kec.unwrap_or(exact_base.kota.unwrap_or(exact_base.id)),
                from_exact_kecamatan: true,
                source: WeatherSource::Bmkg,
                weather,
            });
        }
    }

    // Precedence 5: BMKG `regions[kotaId]`.
    if let Some(regions) = ctx.regions.as_ref() {
        let kota_id = nearest_jakarta_region_id(lat, lng, Some(regions));
        if let Some(kota_base) = regions.get(&kota_id) {
            let weather = if ctx.has_custom_departure_hour {
                pick_region_slot(kota_base, ctx.hour)
            } else {
                kota_base.clone()
            };
            return Some(ResolvedPointWeather {
                kecamatan_id: kec.map(|k| k.id.clone()),
                kecamatan_name: kec.map(|k| k.name.clone()),
                kota_id,
                from_exact_kecamatan: false,
                source: WeatherSource::Bmkg,
                weather,
            });
        }
    }

    // Precedence 6: global `liveRain` / `liveHeavyRain` for unvoted districts when BMKG maps are absent.
    if ctx.global_rain_tier != RainTier::None {
        let kota_id = kota_from_kec.unwrap_or_else(|| nearest_jakarta_region_id(lat, lng, None));
        let is_heavy = ctx.global_rain_tier == RainTier::Heavy;
        let weather = RegionWeather {
            id: kota_id,
            area_name: kota_id.area_name().to_string(),
            lat,
            lng,
            condition: if is_heavy { "Heavy Rain" } else { "Light Rain" }.to_string(),
            weather_code: Some(if is_heavy { 63 } else { 61 }),
            temp_c: None,
            humidity_pct: None,
            is_raining: true,
            is_heavy_rain: is_heavy,
            observed_at: None,
            slots: None,
            kecamatan_id: kec.map(|k| k.id.clone()),
            kecamatan_name: kec.map(|k| k.name.clone()),
            kota: Some(kota_id),
            adm4: None,
        };
        return Some(ResolvedPointWeather {
            kecamatan_id: kec.map(|k| k.id.clone()),
            kecamatan_name: kec.map(|k| k.name.clone()),
            kota_id,
            from_exact_kecamatan: false,
            source: WeatherSource::Bmkg,
            weather,
        });
    }

    None
}

fn sample_start_mid_end(geometry: &[Coord]) -> Vec<Coord> {
    if geometry.is_empty() {
        return Vec::new();
    }
    if geometry.len() == 1 {
        return vec![geometry[0]];
    }
    let start = geometry[0];
    let end = geometry[geometry.len() - 1];
    if geometry.len() == 2 {
        return vec![
            start,
            [(start[0] + end[0]) / 2.0, (start[1] + end[1]) / 2.0],
            end,
        ];
    }
    let mid = geometry[(geometry.len() - 1) / 2];
    vec![start, mid, end]
}

fn resolve_leg_weather(geometry: &[Coord], ctx: &DipmlContext) -> Option<LegWeatherMeta> {
    if !ctx.has_per_location_weather || geometry.is_empty() {
        return None;
    }
    let pts = sample_start_mid_end(geometry);
    let mut seen = HashSet::new();
    let mut resolved = Vec::new();

    for pt in pts {
        if let Some(entry) = resolve_point_weather(pt[1], pt[0], ctx) {
            let dedupe_key = format!(
                "{}|{}",
                entry.kecamatan_id.as_deref().unwrap_or(""),
                entry.kota_id.as_str()
            );
            if seen.insert(dedupe_key) {
                resolved.push(entry);
            }
        }
    }
    if resolved.is_empty() {
        return None;
    }

    let mut max_rank = -1;
    let mut worst_tier = RainTier::None;
    for entry in &resolved {
        let tier = region_rain_tier(&entry.weather);
        let r = rain_tier_rank(tier);
        if r > max_rank {
            max_rank = r;
            worst_tier = tier;
        }
    }

    // First-wins on equal rain rank and source priority (matches original `.find()` ordering).
    let mut display = &resolved[resolved.len() / 2];
    let mut best_priority: u8 = 0;
    let mut found = false;
    for entry in &resolved {
        if rain_tier_rank(region_rain_tier(&entry.weather)) != max_rank {
            continue;
        }
        let prio = weather_source_priority(entry.source);
        if !found || prio > best_priority {
            display = entry;
            best_priority = prio;
            found = true;
        }
    }

    let region_label = if display.from_exact_kecamatan {
        display
            .kecamatan_name
            .clone()
            .unwrap_or_else(|| display.kota_id.short_label().to_string())
    } else {
        display.kota_id.short_label().to_string()
    };

    Some(LegWeatherMeta {
        region_id: display.kota_id,
        region_label,
        kecamatan_id: display.kecamatan_id.clone(),
        kecamatan_name: display.kecamatan_name.clone(),
        weather_condition: display.weather.condition.clone(),
        weather_code: display.weather.weather_code,
        temp_c: display.weather.temp_c,
        rain_tier: worst_tier,
        leg_raining: max_rank >= 1,
        leg_heavy_rain: max_rank >= 2,
        source: display.source,
    })
}

fn filter_alert_kecamatan_names(raw: &[String], kecamatan_data: &KecamatanData) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let canon = if !kecamatan_data.is_empty() {
            match kecamatan_data.match_dki_kecamatan(item) {
                Some((c, _)) => c,
                None => continue,
            }
        } else {
            let n = normalize_kecamatan_name(item);
            if n.is_empty() {
                continue;
            }
            n
        };
        if seen.insert(canon.clone()) {
            out.push(canon);
        }
    }
    out
}

fn format_alert_label(alert: &WeatherAlert, dki_kecamatan: &[String]) -> String {
    let base = if !alert.event.trim().is_empty() {
        alert.event.trim()
    } else if !alert.title.trim().is_empty() {
        alert.title.trim()
    } else {
        "Storm alert"
    };
    if !dki_kecamatan.is_empty() {
        let top: Vec<&str> = dki_kecamatan.iter().take(2).map(String::as_str).collect();
        format!("{base} ({})", top.join(", "))
    } else {
        base.to_string()
    }
}

fn detect_storm_alert(
    geometry: &[Coord],
    alerts: &[WeatherAlert],
    kecamatan_data: &KecamatanData,
) -> Option<(String, i32)> {
    if alerts.is_empty() || geometry.is_empty() {
        return None;
    }
    let samples = sample_geometry_points(geometry, 16);
    let mut leg_kec_set: HashSet<String> = HashSet::new();
    if !kecamatan_data.is_empty() {
        for pt in sample_start_mid_end(geometry) {
            if let Some(k) = kecamatan_data.nearest_kecamatan(pt[1], pt[0], None) {
                leg_kec_set.insert(normalize_kecamatan_name(&k.name));
            }
        }
    }

    let mut best_label: Option<String> = None;
    let mut best_rank: i32 = -1;

    for alert in alerts {
        let dki_kec = filter_alert_kecamatan_names(&alert.kecamatan, kecamatan_data);
        let mut hit = false;

        if let Some(polygons) = alert.polygons.as_ref().filter(|p| !p.is_empty()) {
            for ring in polygons {
                if ring.len() < 3 {
                    continue;
                }
                if samples.iter().any(|&pt| point_in_ring(pt, ring)) {
                    hit = true;
                    break;
                }
            }
        }

        if !hit
            && !kecamatan_data.is_empty()
            && !dki_kec.is_empty()
            && dki_kec.iter().any(|k| leg_kec_set.contains(k))
        {
            hit = true;
        }

        if !hit {
            continue;
        }
        let rank = alert_severity_rank(alert.severity);
        if rank > best_rank {
            best_rank = rank;
            best_label = Some(format_alert_label(alert, &dki_kec));
        }
    }

    best_label.map(|label| (label, best_rank))
}

fn apply_leg_weather_and_alert(
    dipml: &mut DipmlLegInfo,
    geometry: &[Coord],
    ctx: &DipmlContext,
    weather: Option<&LegWeatherMeta>,
) {
    if let Some(lw) = weather {
        dipml.region_id = Some(lw.region_id);
        dipml.region_label = Some(lw.region_label.clone());
        dipml.kecamatan_id = lw.kecamatan_id.clone();
        dipml.kecamatan_name = lw.kecamatan_name.clone();
        dipml.weather_condition = Some(lw.weather_condition.clone());
        dipml.weather_code = lw.weather_code;
        dipml.temp_c = lw.temp_c;
        dipml.leg_raining = Some(lw.leg_raining);
        dipml.leg_heavy_rain = Some(lw.leg_heavy_rain);
        dipml.weather_source = Some(lw.source);
    }
    if !ctx.alerts.is_empty() {
        if let Some((label, _)) = detect_storm_alert(geometry, &ctx.alerts, &ctx.kecamatan_data) {
            dipml.notes.push(format!("Storm alert: {label}"));
            dipml.storm_alert = Some(label);
        }
    }
}

pub fn flood_added_minutes(sev: FloodSeverity) -> u32 {
    match sev {
        FloodSeverity::Unknown => 0,
        FloodSeverity::Minor => 5,
        FloodSeverity::Moderate => 14,
        FloodSeverity::Severe => 28,
    }
}

pub fn flood_score_penalty(sev: FloodSeverity) -> f64 {
    match sev {
        FloodSeverity::Unknown => 0.0,
        FloodSeverity::Minor => 0.0,
        FloodSeverity::Moderate => 20.0,
        FloodSeverity::Severe => 48.0,
    }
}

fn rain_boost_for_mode(mode: TransitMode, tier: Option<&str>, rain_tier: RainTier) -> f64 {
    if rain_tier == RainTier::None || is_rail_mode(mode) || mode == TransitMode::Walk {
        return 0.0;
    }
    let (brt, surface, car, moto) = match rain_tier {
        RainTier::Heavy => (
            RAIN_BOOST_HEAVY_BRT,
            RAIN_BOOST_HEAVY_SURFACE,
            RAIN_BOOST_HEAVY_CAR,
            RAIN_BOOST_HEAVY_MOTO,
        ),
        RainTier::Light => (
            RAIN_BOOST_LIGHT_BRT,
            RAIN_BOOST_LIGHT_SURFACE,
            RAIN_BOOST_LIGHT_CAR,
            RAIN_BOOST_LIGHT_MOTO,
        ),
        RainTier::None => return 0.0,
    };
    match mode {
        TransitMode::OjolCar => car,
        TransitMode::OjolMoto => moto,
        TransitMode::Tj if tier == Some("brt") => brt,
        _ => surface,
    }
}

fn clamp_f64(v: f64, min: f64, max: f64) -> f64 {
    if !v.is_finite() {
        return min;
    }
    v.clamp(min, max)
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn sample_geometry_points(geometry: &[Coord], max_points: usize) -> Vec<Coord> {
    if geometry.is_empty() {
        return Vec::new();
    }
    if geometry.len() == 1 {
        return vec![geometry[0]];
    }
    if geometry.len() == 2 {
        let steps = max_points.saturating_sub(1).clamp(1, 8);
        let [a, b] = [geometry[0], geometry[1]];
        let mut pts = Vec::with_capacity(steps + 1);
        for i in 0..=steps {
            let t = (i as f64) / (steps as f64);
            pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
        return pts;
    }
    if geometry.len() <= max_points {
        return geometry.to_vec();
    }
    let mut out = Vec::with_capacity(max_points);
    let last = (geometry.len() - 1) as f64;
    let denom = (max_points - 1) as f64;
    for i in 0..max_points {
        let idx = ((i as f64 / denom) * last).round() as usize;
        out.push(geometry[idx.min(geometry.len() - 1)]);
    }
    out
}

fn point_in_ring(pt: Coord, ring: &[Coord]) -> bool {
    if ring.len() < 3 {
        return false;
    }
    let (x, y) = (pt[0], pt[1]);
    let mut inside = false;
    let mut j = ring.len() - 1;
    for i in 0..ring.len() {
        let (xi, yi) = (ring[i][0], ring[i][1]);
        let (xj, yj) = (ring[j][0], ring[j][1]);
        let intersects =
            ((yi > y) != (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-18) + xi);
        if intersects {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn point_in_polygon(pt: Coord, polygon: &[Vec<Coord>]) -> bool {
    let Some(outer) = polygon.first() else {
        return false;
    };
    if !point_in_ring(pt, outer) {
        return false;
    }
    for hole in polygon.iter().skip(1) {
        if point_in_ring(pt, hole) {
            return false;
        }
    }
    true
}

fn flood_rank(sev: FloodSeverity) -> i32 {
    match sev {
        FloodSeverity::Severe => 3,
        FloodSeverity::Moderate => 2,
        FloodSeverity::Minor => 1,
        FloodSeverity::Unknown => 0,
    }
}

fn point_hits_flood_zone(pt: Coord, zone: &FloodZone) -> bool {
    if let Some(poly) = zone.polygon.as_ref().filter(|p| !p.is_empty()) {
        if point_in_polygon(pt, poly) {
            return true;
        }
    }
    if !zone.lat.is_finite() || !zone.lng.is_finite() {
        return false;
    }
    let max_meters = (zone.radius_km + FLOOD_RADIUS_BUFFER_KM).max(0.0) * 1000.0;
    haversine_meters(pt, [zone.lng, zone.lat]) <= max_meters
}

pub fn detect_flood_severity(geometry: &[Coord], zones: &[FloodZone]) -> Option<FloodSeverity> {
    if zones.is_empty() || geometry.is_empty() {
        return None;
    }
    let samples = sample_geometry_points(geometry, 16);
    let mut best: Option<FloodSeverity> = None;
    let mut best_rank: i32 = -1;

    for zone in zones {
        if !samples.iter().any(|&pt| point_hits_flood_zone(pt, zone)) {
            continue;
        }
        let rank = flood_rank(zone.severity);
        if rank > best_rank {
            best_rank = rank;
            best = Some(zone.severity);
        }
    }
    best
}

fn high_spread_for_level(level: TrafficLevel) -> f64 {
    match level {
        TrafficLevel::Severe => HIGH_SPREAD_SEVERE,
        TrafficLevel::Heavy => HIGH_SPREAD_HEAVY,
        TrafficLevel::Clear | TrafficLevel::Moderate => 1.0,
    }
}

fn apply_ride_multiplier(
    base_low: u32,
    base_high: u32,
    multiplier: f64,
    level: TrafficLevel,
    cfd_added: u32,
    flood_added: u32,
) -> (u32, u32, u32) {
    let high_spread = high_spread_for_level(level);
    let adj_low = ((base_low as f64) * multiplier)
        .round()
        .max(base_low as f64) as u32;
    let adj_high = ((base_high as f64) * multiplier * high_spread)
        .round()
        .max((adj_low + 1) as f64) as u32;
    let sum_adj = (adj_low + adj_high) as f64;
    let sum_base = (base_low + base_high) as f64;
    let traffic_added = ((sum_adj - sum_base) / 2.0).round().max(0.0) as u32;
    (
        adj_low + cfd_added + flood_added,
        adj_high + cfd_added + flood_added,
        traffic_added + cfd_added + flood_added,
    )
}

fn capitalize_severity(sev: FloodSeverity) -> &'static str {
    match sev {
        FloodSeverity::Unknown => "Unknown",
        FloodSeverity::Minor => "Minor",
        FloodSeverity::Moderate => "Moderate",
        FloodSeverity::Severe => "Severe",
    }
}

fn capitalize_level(level: TrafficLevel) -> &'static str {
    match level {
        TrafficLevel::Clear => "Clear",
        TrafficLevel::Moderate => "Moderate",
        TrafficLevel::Heavy => "Heavy",
        TrafficLevel::Severe => "Severe",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn load_real_dipml() -> DipmlTraffic {
        let data_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../data");
        DipmlTraffic::load_from_dir(&data_dir).expect("load real dipml_traffic.json")
    }

    #[test]
    fn loads_validates_and_matches_known_confidence_counts() {
        let dipml = load_real_dipml();
        assert_eq!(dipml.lines.len(), 202);
        assert_eq!(dipml.periods.len(), 8);
        assert_eq!(dipml.ganjil_genap_roads.len(), 25);

        let count_conf =
            |c: TrafficConfidence| dipml.lines.values().filter(|lp| lp.confidence == c).count();
        assert_eq!(count_conf(TrafficConfidence::RailImmune), 9);
        assert_eq!(count_conf(TrafficConfidence::AreaEstimate), 4);
        assert_eq!(
            dipml.lines["jak-37"].confidence,
            TrafficConfidence::AreaEstimate
        );
        assert_eq!(
            dipml.lines["mrt-ns"].confidence,
            TrafficConfidence::RailImmune
        );
        assert!(dipml.lines["tj-1"].is_cfd_corridor);
        assert!(dipml.lines["tj-1"].is_ganjil_genap);
    }

    #[test]
    fn wib_conversion_and_period_buckets_match_ts() {
        // 1970-01-01 00:00:00 UTC -> Thu 07:00 WIB (day_of_week = 3, hour = 7.0)
        assert_eq!(wib_from_unix_secs(0), (3, 7.0));
        // 1970-01-03 18:30:00 UTC -> Sun 01:30 WIB (day_of_week = 6, hour = 1.5)
        assert_eq!(
            wib_from_unix_secs(2 * 86_400 + 18 * 3600 + 30 * 60),
            (6, 1.5)
        );

        assert_eq!(period_index_for_hour(0.0), 0);
        assert_eq!(period_index_for_hour(5.99), 0);
        assert_eq!(period_index_for_hour(6.0), 1);
        assert_eq!(period_index_for_hour(9.0), 2);
        assert_eq!(period_index_for_hour(12.0), 3);
        assert_eq!(period_index_for_hour(14.0), 4);
        assert_eq!(period_index_for_hour(16.0), 5);
        assert_eq!(period_index_for_hour(18.5), 5);
        assert_eq!(period_index_for_hour(19.0), 6);
        assert_eq!(period_index_for_hour(22.0), 7);
        assert_eq!(period_index_for_hour(24.0), 0);
    }

    #[test]
    fn ganjil_genap_and_cfd_hours_match_official_windows() {
        assert!(is_ganjil_genap_hours(0, 6.0));
        assert!(is_ganjil_genap_hours(2, 9.99));
        assert!(!is_ganjil_genap_hours(2, 10.0));
        assert!(is_ganjil_genap_hours(4, 16.0));
        assert!(is_ganjil_genap_hours(2, 20.5));
        assert!(!is_ganjil_genap_hours(2, 21.0));
        assert!(!is_ganjil_genap_hours(5, 8.0));
        assert!(!is_ganjil_genap_hours(6, 18.0));

        assert!(is_cfd_hours(6, 6.0));
        assert!(is_cfd_hours(6, 9.5));
        assert!(!is_cfd_hours(6, 10.0));
        assert!(!is_cfd_hours(2, 8.0));
    }

    #[test]
    fn point_in_polygon_with_hole_and_radius_buffer() {
        let outer = vec![
            [106.80, -6.22],
            [106.84, -6.22],
            [106.84, -6.18],
            [106.80, -6.18],
            [106.80, -6.22],
        ];
        let hole = vec![
            [106.815, -6.205],
            [106.825, -6.205],
            [106.825, -6.195],
            [106.815, -6.195],
            [106.815, -6.205],
        ];
        let zone = FloodZone {
            id: "test".to_string(),
            name: "Test Zone".to_string(),
            severity: FloodSeverity::Moderate,
            lat: -6.10,
            lng: 106.90,
            radius_km: 0.1,
            polygon: Some(vec![outer, hole]),
        };
        assert!(point_hits_flood_zone([106.81, -6.19], &zone));
        assert!(!point_hits_flood_zone([106.82, -6.20], &zone)); // inside hole
        assert!(point_hits_flood_zone([106.90, -6.10], &zone)); // center radius hit
    }

    #[test]
    fn wed_peak_vs_sun_evening_and_rail_immunity() {
        let dipml = load_real_dipml();
        let make_ctx = |dow: usize, hour: f64| DipmlContext {
            day_of_week: dow,
            hour,
            hour_index: (hour.floor() as usize).min(23),
            period_index: period_index_for_hour(hour),
            has_custom_departure_hour: true,
            user_raining: false,
            apply_wet_road_delays: true,
            rain_tier: RainTier::None,
            global_rain_tier: RainTier::None,
            live_weather_used: false,
            flood_zones: Vec::new(),
            regions: None,
            kecamatan_weather: None,
            weather_overrides: BTreeMap::new(),
            kecamatan_data: Arc::new(KecamatanData::empty()),
            has_per_location_weather: false,
            alerts: Vec::new(),
        };

        let wed_ctx = make_ctx(2, 18.0);
        let sun_ctx = make_ctx(6, 18.0);

        let tj1_wed = dipml.evaluate_leg_dipml(
            TransitMode::Tj,
            Some("tj-1"),
            &[[106.8230, -6.1919], [106.8130, -6.1350]],
            None,
            &wed_ctx,
            20,
            30,
            0,
            0,
        );
        let tj1_sun = dipml.evaluate_leg_dipml(
            TransitMode::Tj,
            Some("tj-1"),
            &[[106.8230, -6.1919], [106.8130, -6.1350]],
            None,
            &sun_ctx,
            20,
            30,
            0,
            0,
        );
        assert!(
            tj1_wed.dipml.multiplier > tj1_sun.dipml.multiplier,
            "expected Wed 18:00 ({}) > Sun 18:00 ({})",
            tj1_wed.dipml.multiplier,
            tj1_sun.dipml.multiplier
        );
        assert!(tj1_wed.dipml.added_minutes > tj1_sun.dipml.added_minutes);

        // Rail strictly 1.00x even in severe flood + heavy rain
        let extreme_ctx = DipmlContext {
            day_of_week: 2,
            hour: 18.0,
            hour_index: 18,
            period_index: 5,
            has_custom_departure_hour: true,
            user_raining: false,
            apply_wet_road_delays: true,
            rain_tier: RainTier::Heavy,
            global_rain_tier: RainTier::Heavy,
            live_weather_used: true,
            flood_zones: vec![FloodZone {
                id: "f1".to_string(),
                name: "Severe Flood".to_string(),
                severity: FloodSeverity::Severe,
                lat: -6.1919,
                lng: 106.8230,
                radius_km: 5.0,
                polygon: None,
            }],
            regions: None,
            kecamatan_weather: None,
            weather_overrides: BTreeMap::new(),
            kecamatan_data: Arc::new(KecamatanData::empty()),
            has_per_location_weather: false,
            alerts: Vec::new(),
        };
        let mrt = dipml.evaluate_leg_dipml(
            TransitMode::Mrt,
            Some("mrt-ns"),
            &[[106.7981, -6.2445], [106.8230, -6.1919]],
            None,
            &extreme_ctx,
            12,
            15,
            0,
            0,
        );
        assert_eq!(mrt.dipml.multiplier, 1.0);
        assert_eq!(mrt.dipml.added_minutes, 0);
        assert_eq!(mrt.dipml.confidence, TrafficConfidence::RailImmune);
        assert_eq!(mrt.dipml.flood_severity, None);
        assert_eq!(mrt.duration_min, [12, 15]);
    }

    #[test]
    fn user_vote_respects_use_live_context_and_keeps_flood_decoupled() {
        use crate::models::{
            OperatingHours, Preferences, ReportedWeatherCondition, RouteEndpoint,
            WEATHER_VOTE_TTL_MS,
        };
        use crate::router::iso_utc_from_unix_ms;

        let dipml = load_real_dipml();
        let data_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../data");
        let kecamatan = Arc::new(KecamatanData::load_from_dir(&data_dir).expect("load kecamatan"));
        let now_ms = now_unix_ms();
        let voted_at = iso_utc_from_unix_ms(now_ms - 60_000);
        let expires_at = iso_utc_from_unix_ms(now_ms + WEATHER_VOTE_TTL_MS);

        let mut overrides = BTreeMap::new();
        overrides.insert(
            "jaksel-jagakarsa".to_string(),
            WeatherOverride {
                kecamatan_id: "jaksel-jagakarsa".to_string(),
                condition: ReportedWeatherCondition::HeavyRain,
                source: WeatherOverrideSource::UserVote,
                voted_at,
                expires_at,
            },
        );
        let flood = FloodZone {
            id: "f-jgk".to_string(),
            name: "Jagakarsa Flood".to_string(),
            severity: FloodSeverity::Moderate,
            lat: -6.32474,
            lng: 106.81981,
            radius_km: 1.0,
            polygon: None,
        };
        let coord = [106.81981, -6.32474];
        let geom = vec![coord, [106.8205, -6.3240]];

        let make_req = |use_live: bool| RouteRequest {
            origin: RouteEndpoint {
                label: "SMAN 49".to_string(),
                coord,
                place_id: None,
                is_pin_drop: None,
            },
            destination: RouteEndpoint {
                label: "Jagakarsa".to_string(),
                coord: [106.8205, -6.3240],
                place_id: None,
                is_pin_drop: None,
            },
            preferences: Preferences {
                max_walk_meters: 1000,
                allow_ojol_moto: true,
                allow_ojol_car: true,
                max_budget_idr: Some(50000),
                max_transfers: Some(2),
            },
            conditions: Vec::new(),
            day_of_week: Some(5), // Saturday — no Ganjil Genap or CFD
            departure_hour: None,
            use_live_context: Some(use_live),
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: Some(vec![flood.clone()]),
            regions: None,
            kecamatan_weather: None,
            weather_overrides: Some(overrides.clone()),
            alerts: None,
        };
        let line = TransitLine {
            id: "tj-test-jgk".to_string(),
            code: "TEST".to_string(),
            name: "Test Feeder".to_string(),
            mode: TransitMode::Tj,
            color: "#0B63B6".to_string(),
            is_loop: None,
            one_way: None,
            operating_hours: OperatingHours {
                open: 5.0,
                close: 22.0,
                is_24h: None,
            },
            headway_min: [10, 15],
            base_fare_idr: 3500,
            fare_per_km_idr: None,
            paths: vec![geom.clone()],
            stop_ids: Vec::new(),
            direction_note: None,
            tier: Some("feeder".to_string()),
            source: None,
        };
        let empty_conditions = HashSet::new();

        // Dry baseline (no overrides, use_live = false)
        let mut dry_req = make_req(false);
        dry_req.weather_overrides = None;
        let dry_ctx =
            build_dipml_context_with_kecamatan(&dry_req, &empty_conditions, kecamatan.clone());
        let dry_mult = dipml.get_line_traffic_multiplier(&line, &dry_ctx, Some(coord));

        // Case A: use_live_context = false + user_vote heavy_rain -> 0.0 rain boost, rain_adjusted = false, flood decoupled
        let off_ctx = build_dipml_context_with_kecamatan(
            &make_req(false),
            &empty_conditions,
            kecamatan.clone(),
        );
        assert!(!off_ctx.apply_wet_road_delays);
        let off_mult = dipml.get_line_traffic_multiplier(&line, &off_ctx, Some(coord));
        assert!((off_mult - dry_mult).abs() < 1e-9);
        let off_leg_res = dipml.evaluate_leg_dipml(
            TransitMode::OjolCar,
            None,
            &geom,
            None,
            &off_ctx,
            10,
            15,
            4,
            8,
        );
        assert_eq!(
            off_leg_res.dipml.weather_source,
            Some(WeatherSource::UserVote)
        );
        assert_eq!(off_leg_res.dipml.leg_raining, Some(true));
        assert_eq!(
            off_leg_res.dipml.flood_severity,
            Some(FloodSeverity::Moderate)
        );
        assert!(!off_leg_res
            .dipml
            .notes
            .iter()
            .any(|n| n.contains("rain slowdown")));
        let off_leg = RouteLeg {
            id: "leg-car".to_string(),
            mode: TransitMode::OjolCar,
            line_id: None,
            line_code: None,
            line_name: None,
            color: "#0F766E".to_string(),
            from_name: "A".to_string(),
            to_name: "B".to_string(),
            stop_count: None,
            distance_meters: 1000,
            duration_min: off_leg_res.duration_min,
            wait_min: None,
            fare_idr: [20000, 28000],
            geometry: geom.clone(),
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: None,
            dipml: Some(off_leg_res.dipml),
        };
        let off_summary =
            dipml.summarize_route_dipml(&[off_leg], &off_ctx, Some(coord), Some(geom[1]));
        assert!(!off_summary.summary.rain_adjusted);
        assert_eq!(off_summary.summary.rain_source, None);
        assert!(!off_summary.summary.live_weather_used);
        assert!(!off_summary
            .summary
            .highlights
            .iter()
            .any(|h| h.contains("Rain (you)")));

        // Case B: use_live_context = true + user_vote heavy_rain -> rain_adjusted = true, "Rain (you)" highlight
        let mut on_req = make_req(true);
        on_req.flood_zones = None;
        let on_ctx = build_dipml_context_with_kecamatan(&on_req, &empty_conditions, kecamatan);
        assert!(on_ctx.apply_wet_road_delays);
        let on_mult = dipml.get_line_traffic_multiplier(&line, &on_ctx, Some(coord));
        assert!(
            on_mult > dry_mult,
            "expected rain boost ({on_mult}) > dry ({dry_mult})"
        );
        let on_leg_res = dipml.evaluate_leg_dipml(
            TransitMode::OjolCar,
            None,
            &geom,
            None,
            &on_ctx,
            10,
            15,
            4,
            8,
        );
        assert_eq!(
            on_leg_res.dipml.weather_source,
            Some(WeatherSource::UserVote)
        );
        assert!(on_leg_res
            .dipml
            .notes
            .iter()
            .any(|n| n == "Heavy rain slowdown (you)"));
        let on_leg = RouteLeg {
            id: "leg-car".to_string(),
            mode: TransitMode::OjolCar,
            line_id: None,
            line_code: None,
            line_name: None,
            color: "#0F766E".to_string(),
            from_name: "A".to_string(),
            to_name: "B".to_string(),
            stop_count: None,
            distance_meters: 1000,
            duration_min: on_leg_res.duration_min,
            wait_min: None,
            fare_idr: [20000, 28000],
            geometry: geom.clone(),
            is_hail_anywhere: None,
            direction_hint: None,
            low_confidence_wait: None,
            closed_warning: None,
            deep_link: None,
            dipml: Some(on_leg_res.dipml),
        };
        let on_summary =
            dipml.summarize_route_dipml(&[on_leg], &on_ctx, Some(coord), Some(geom[1]));
        assert!(on_summary.summary.rain_adjusted);
        assert_eq!(
            on_summary.summary.rain_source,
            Some(WeatherSource::UserVote)
        );
        assert!(!on_summary.summary.live_weather_used);
        assert!(
            on_summary
                .summary
                .highlights
                .iter()
                .any(|h| h == "Rain (you)"),
            "expected 'Rain (you)' highlight, got {:?}",
            on_summary.summary.highlights
        );
    }

    #[test]
    fn build_dipml_context_caps_weather_overrides_at_five() {
        use crate::models::{
            Preferences, ReportedWeatherCondition, RouteEndpoint, WEATHER_VOTE_TTL_MS,
        };
        use crate::router::iso_utc_from_unix_ms;

        let now_ms = now_unix_ms();
        let voted_at = iso_utc_from_unix_ms(now_ms - 60_000);
        let expires_at = iso_utc_from_unix_ms(now_ms + WEATHER_VOTE_TTL_MS);
        let mut overrides = BTreeMap::new();
        for id in [
            "jaksel-jagakarsa",
            "jaksel-cilandak",
            "jaksel-tebet",
            "jakpus-menteng",
            "jakpus-gambir",
            "jakpus-kemayoran",
        ] {
            overrides.insert(
                id.to_string(),
                WeatherOverride {
                    kecamatan_id: id.to_string(),
                    condition: ReportedWeatherCondition::LightRain,
                    source: WeatherOverrideSource::UserVote,
                    voted_at: voted_at.clone(),
                    expires_at: expires_at.clone(),
                },
            );
        }
        let req = RouteRequest {
            origin: RouteEndpoint {
                label: "A".to_string(),
                coord: [106.82, -6.20],
                place_id: None,
                is_pin_drop: None,
            },
            destination: RouteEndpoint {
                label: "B".to_string(),
                coord: [106.83, -6.19],
                place_id: None,
                is_pin_drop: None,
            },
            preferences: Preferences {
                max_walk_meters: 1000,
                allow_ojol_moto: true,
                allow_ojol_car: true,
                max_budget_idr: None,
                max_transfers: None,
            },
            conditions: Vec::new(),
            day_of_week: None,
            departure_hour: None,
            use_live_context: Some(true),
            live_rain: None,
            live_heavy_rain: None,
            flood_zones: None,
            regions: None,
            kecamatan_weather: None,
            weather_overrides: Some(overrides),
            alerts: None,
        };
        let ctx = build_dipml_context(&req, &HashSet::new());
        assert_eq!(
            ctx.weather_overrides.len(),
            MAX_WEATHER_OVERRIDES_PER_REQUEST
        );
    }
}
