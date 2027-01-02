use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Canonical engine identifier emitted by the Rust/Axum backend.
pub const ENGINE_ID: &str = "rust-axum-v1";

/// Community weather vote window (30 minutes).
pub const WEATHER_VOTE_WINDOW_MINUTES: u32 = 30;
pub const WEATHER_VOTE_TTL_MS: i64 = (WEATHER_VOTE_WINDOW_MINUTES as i64) * 60 * 1000;
pub const WEATHER_VOTE_MIN_QUORUM: u32 = 3;
pub const MAX_WEATHER_OVERRIDES_PER_REQUEST: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportedWeatherCondition {
    Dry,
    LightRain,
    HeavyRain,
    Thunderstorm,
}

impl ReportedWeatherCondition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dry => "dry",
            Self::LightRain => "light_rain",
            Self::HeavyRain => "heavy_rain",
            Self::Thunderstorm => "thunderstorm",
        }
    }

    pub fn parse_wire(s: &str) -> Option<Self> {
        match s {
            "dry" => Some(Self::Dry),
            "light_rain" => Some(Self::LightRain),
            "heavy_rain" => Some(Self::HeavyRain),
            "thunderstorm" => Some(Self::Thunderstorm),
            _ => None,
        }
    }

    pub fn display_condition(self) -> &'static str {
        match self {
            Self::Dry => "Clear",
            Self::LightRain => "Light Rain",
            Self::HeavyRain => "Heavy Rain",
            Self::Thunderstorm => "Thunderstorm",
        }
    }

    pub fn weather_code(self) -> i32 {
        match self {
            Self::Dry => 0,
            Self::LightRain => 61,
            Self::HeavyRain => 63,
            Self::Thunderstorm => 95,
        }
    }

    pub fn is_raining(self) -> bool {
        !matches!(self, Self::Dry)
    }

    pub fn is_heavy_rain(self) -> bool {
        matches!(self, Self::HeavyRain | Self::Thunderstorm)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WeatherOverrideSource {
    UserVote,
    CommunityQuorum,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WeatherSource {
    UserVote,
    CommunityQuorum,
    Bmkg,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherOverride {
    pub kecamatan_id: String,
    pub condition: ReportedWeatherCondition,
    pub source: WeatherOverrideSource,
    pub voted_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherVoteCounts {
    pub dry: u32,
    pub light_rain: u32,
    pub heavy_rain: u32,
    pub thunderstorm: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KecamatanWeatherConsensus {
    pub kecamatan_id: String,
    pub kecamatan_name: String,
    pub total_votes: u32,
    pub counts: WeatherVoteCounts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leading_condition: Option<ReportedWeatherCondition>,
    pub leading_votes: u32,
    pub quorum_met: bool,
    pub override_applied: bool,
    pub window_minutes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherVoteRequest {
    pub kecamatan_id: String,
    #[serde(default)]
    pub accurate: bool,
    #[serde(default)]
    pub reported_condition: Option<ReportedWeatherCondition>,
    #[serde(default)]
    pub predicted_condition: Option<String>,
    pub voter_token: String,
    #[serde(default)]
    pub withdraw: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherVoteResponse {
    pub saved: bool,
    pub kecamatan_id: String,
    pub kecamatan_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accurate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_condition: Option<ReportedWeatherCondition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    pub consensus: KecamatanWeatherConsensus,
}

/// GeoJSON coordinate tuple: `[longitude, latitude]`.
pub type Coord = [f64; 2];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Lang {
    En,
    Id,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransitMode {
    Walk,
    Mrt,
    Lrt,
    Krl,
    Tj,
    Mikrotrans,
    OjolMoto,
    OjolCar,
}

impl TransitMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Walk => "walk",
            Self::Mrt => "mrt",
            Self::Lrt => "lrt",
            Self::Krl => "krl",
            Self::Tj => "tj",
            Self::Mikrotrans => "mikrotrans",
            Self::OjolMoto => "ojol_moto",
            Self::OjolCar => "ojol_car",
        }
    }

    pub fn is_public_transit(self) -> bool {
        !matches!(self, Self::Walk | Self::OjolMoto | Self::OjolCar)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConditionId {
    Raining,
    HeavyBags,
    InHurry,
    AvoidCrowds,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalizedText {
    #[serde(rename = "en")]
    pub en: String,
    #[serde(rename = "id")]
    pub id: String,
}

impl LocalizedText {
    pub fn new(en: impl Into<String>, id: impl Into<String>) -> Self {
        Self {
            en: en.into(),
            id: id.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stop {
    pub id: String,
    pub name: String,
    pub mode: TransitMode,
    pub coord: Coord,
    pub district: String,
    pub line_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_interchange: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatingHours {
    /// Opening hour in 24h local Jakarta time (WIB), e.g. 5 or 5.5.
    pub open: f64,
    /// Closing hour in 24h local Jakarta time (WIB), e.g. 23 or 24.
    pub close: f64,
    #[serde(rename = "is24h", skip_serializing_if = "Option::is_none")]
    pub is_24h: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitLine {
    pub id: String,
    pub code: String,
    pub name: String,
    pub mode: TransitMode,
    pub color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_loop: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub one_way: Option<bool>,
    pub operating_hours: OperatingHours,
    pub headway_min: [u32; 2],
    pub base_fare_idr: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fare_per_km_idr: Option<f64>,
    pub paths: Vec<Vec<Coord>>,
    pub stop_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction_note: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlaceCategory {
    Station,
    Mall,
    Campus,
    Office,
    Landmark,
    Neighborhood,
    Kecamatan,
    Kelurahan,
    Street,
    Alley,
    Poi,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub id: String,
    pub name: String,
    pub aliases: Vec<String>,
    pub category: PlaceCategory,
    pub district: String,
    pub coord: Coord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_area: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickTrip {
    pub id: String,
    pub origin: RouteEndpoint,
    pub destination: RouteEndpoint,
    pub label: LocalizedText,
    pub tag: LocalizedText,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    pub max_walk_meters: u32,
    pub allow_ojol_moto: bool,
    pub allow_ojol_car: bool,
    pub max_budget_idr: Option<u64>,
    pub max_transfers: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteEndpoint {
    pub label: String,
    pub coord: Coord,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_pin_drop: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TrafficLevel {
    Clear,
    Moderate,
    Heavy,
    Severe,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrafficConfidence {
    RoadData,
    PartialRoad,
    AreaEstimate,
    RailImmune,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DipmlSourceLabel {
    RoadData,
    Mixed,
    AreaEstimate,
    RailImmune,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FloodSeverity {
    Unknown,
    Minor,
    Moderate,
    Severe,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FloodZone {
    pub id: String,
    pub name: String,
    pub severity: FloodSeverity,
    pub lat: f64,
    pub lng: f64,
    pub radius_km: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polygon: Option<Vec<Vec<Coord>>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveContextSource {
    Backend,
    Direct,
    Offline,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveWeather {
    pub available: bool,
    pub provider: String,
    pub area_name: String,
    pub condition: String,
    pub weather_code: Option<i32>,
    pub temp_c: Option<f64>,
    pub humidity_pct: Option<f64>,
    pub is_raining: bool,
    pub is_heavy_rain: bool,
    pub observed_at: Option<String>,
    pub attribution: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveFloods {
    pub available: bool,
    pub provider: String,
    pub active_count: usize,
    pub max_severity: FloodSeverity,
    pub zones: Vec<FloodZone>,
    pub attribution: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JakartaRegionId {
    Pusat,
    Selatan,
    Barat,
    Timur,
    Utara,
}

impl JakartaRegionId {
    pub const ALL: [Self; 5] = [
        Self::Pusat,
        Self::Selatan,
        Self::Barat,
        Self::Timur,
        Self::Utara,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pusat => "pusat",
            Self::Selatan => "selatan",
            Self::Barat => "barat",
            Self::Timur => "timur",
            Self::Utara => "utara",
        }
    }

    pub fn adm4(self) -> &'static str {
        match self {
            Self::Pusat => "31.71.03.1001",
            Self::Selatan => "31.74.01.1001",
            Self::Barat => "31.73.01.1001",
            Self::Timur => "31.75.01.1001",
            Self::Utara => "31.72.01.1001",
        }
    }

    pub fn area_name(self) -> &'static str {
        match self {
            Self::Pusat => "Jakarta Pusat",
            Self::Selatan => "Jakarta Selatan",
            Self::Barat => "Jakarta Barat",
            Self::Timur => "Jakarta Timur",
            Self::Utara => "Jakarta Utara",
        }
    }

    pub fn short_label(self) -> &'static str {
        match self {
            Self::Pusat => "Central Jakarta",
            Self::Selatan => "South Jakarta",
            Self::Barat => "West Jakarta",
            Self::Timur => "East Jakarta",
            Self::Utara => "North Jakarta",
        }
    }

    /// Verified BMKG reference coordinate `(lat, lng)`.
    pub fn lat_lng(self) -> (f64, f64) {
        match self {
            Self::Pusat => (-6.1647, 106.8454),
            Self::Selatan => (-6.2338, 106.8555),
            Self::Barat => (-6.1387, 106.7238),
            Self::Timur => (-6.2117, 106.8690),
            Self::Utara => (-6.1220, 106.8000),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionForecastSlot {
    pub local_datetime: String,
    pub hour_wib: f64,
    pub condition: String,
    pub weather_code: Option<i32>,
    pub temp_c: Option<f64>,
    pub humidity_pct: Option<f64>,
    pub is_raining: bool,
    pub is_heavy_rain: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KecamatanEntry {
    pub id: String,
    pub name: String,
    pub kota: String,
    pub kota_label: String,
    pub adm4: String,
    pub kelurahan_name: String,
    pub lat: f64,
    pub lng: f64,
    #[serde(default)]
    pub is_island: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
}

impl KecamatanEntry {
    pub fn kota_region_id(&self) -> Option<JakartaRegionId> {
        match self.kota.as_str() {
            "pusat" => Some(JakartaRegionId::Pusat),
            "selatan" => Some(JakartaRegionId::Selatan),
            "barat" => Some(JakartaRegionId::Barat),
            "timur" => Some(JakartaRegionId::Timur),
            "utara" => Some(JakartaRegionId::Utara),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KecamatanPayload {
    pub version: String,
    pub source: String,
    pub verified_at: String,
    pub total_count: usize,
    pub mainland_count: usize,
    pub kecamatan: Vec<KecamatanEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionWeather {
    pub id: JakartaRegionId,
    pub area_name: String,
    pub lat: f64,
    pub lng: f64,
    pub condition: String,
    pub weather_code: Option<i32>,
    pub temp_c: Option<f64>,
    pub humidity_pct: Option<f64>,
    pub is_raining: bool,
    pub is_heavy_rain: bool,
    pub observed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slots: Option<Vec<RegionForecastSlot>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kecamatan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kecamatan_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kota: Option<JakartaRegionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adm4: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WeatherAlertSeverity {
    Minor,
    Moderate,
    Severe,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherAlert {
    pub id: String,
    pub title: String,
    pub severity: WeatherAlertSeverity,
    pub event: String,
    pub kecamatan: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_kecamatan: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spread_kecamatan: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affected_kota: Option<Vec<JakartaRegionId>>,
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polygons: Option<Vec<Vec<Coord>>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveContext {
    pub source: LiveContextSource,
    pub fetched_at: Option<String>,
    pub weather: Option<LiveWeather>,
    pub floods: Option<LiveFloods>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub regions: Option<BTreeMap<JakartaRegionId, RegionWeather>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kecamatan_weather: Option<BTreeMap<String, RegionWeather>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_weather: Option<BTreeMap<String, KecamatanWeatherConsensus>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alerts: Option<Vec<WeatherAlert>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlLegInfo {
    pub multiplier: f64,
    pub added_minutes: u32,
    pub jam_factor: f64,
    pub level: TrafficLevel,
    pub confidence: TrafficConfidence,
    pub coverage_pct: f64,
    pub is_ganjil_genap_active: bool,
    pub is_cfd_active: bool,
    pub flood_severity: Option<FloodSeverity>,
    pub notes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region_id: Option<JakartaRegionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kecamatan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kecamatan_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weather_condition: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weather_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temp_c: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leg_raining: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leg_heavy_rain: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weather_source: Option<WeatherSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storm_alert: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DipmlRouteSummary {
    pub day_of_week: u8,
    pub departure_hour: f64,
    pub overall_level: TrafficLevel,
    pub confidence: TrafficConfidence,
    pub added_minutes: u32,
    pub rail_immune: bool,
    pub ganjil_genap_affected: bool,
    pub cfd_affected: bool,
    pub flood_severity: Option<FloodSeverity>,
    pub rain_adjusted: bool,
    pub live_weather_used: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rain_source: Option<WeatherSource>,
    pub source_label: DipmlSourceLabel,
    pub highlights: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_region_id: Option<JakartaRegionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_region_id: Option<JakartaRegionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_kecamatan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_kecamatan_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_kecamatan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_kecamatan_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weather_split: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storm_alert: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteRequest {
    pub origin: RouteEndpoint,
    pub destination: RouteEndpoint,
    pub preferences: Preferences,
    #[serde(default)]
    pub conditions: Vec<ConditionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day_of_week: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub departure_hour: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_live_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_rain: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_heavy_rain: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flood_zones: Option<Vec<FloodZone>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub regions: Option<BTreeMap<JakartaRegionId, RegionWeather>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kecamatan_weather: Option<BTreeMap<String, RegionWeather>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weather_overrides: Option<BTreeMap<String, WeatherOverride>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alerts: Option<Vec<WeatherAlert>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepLink {
    pub gojek: String,
    pub grab: String,
    pub target_label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteLeg {
    pub id: String,
    pub mode: TransitMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_name: Option<String>,
    pub color: String,
    pub from_name: String,
    pub to_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_count: Option<u32>,
    pub distance_meters: u32,
    pub duration_min: [u32; 2],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_min: Option<[u32; 2]>,
    pub fare_idr: [u64; 2],
    pub geometry: Vec<Coord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_hail_anywhere: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction_hint: Option<LocalizedText>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_confidence_wait: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_warning: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deep_link: Option<DeepLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dipml: Option<DipmlLegInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleKey {
    MaxWalk,
    OjolMoto,
    OjolCar,
    MaxBudget,
    MaxTransfers,
    ConditionConflict,
    NightService,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleSeverity {
    Soft,
    Hard,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleViolation {
    pub rule: RuleKey,
    pub severity: RuleSeverity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_value: Option<u64>,
    pub summary: LocalizedText,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteTier {
    BestMatch,
    CloseAlternative,
    Fallback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RouteTag {
    Fastest,
    Cheapest,
    LeastWalk,
    FewestTransfers,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteOption {
    pub id: String,
    pub tier: RouteTier,
    pub legs: Vec<RouteLeg>,
    pub total_duration_min: [u32; 2],
    pub total_fare_idr: [u64; 2],
    pub total_walk_meters: u32,
    pub transfers: u32,
    pub violations: Vec<RuleViolation>,
    pub tags: Vec<RouteTag>,
    pub score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary_note: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dipml: Option<DipmlRouteSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteResponse {
    pub request: RouteRequest,
    pub routes: Vec<RouteOption>,
    pub conflict_notes: Vec<LocalizedText>,
    pub is_after_hours: bool,
    pub generated_at: String,
    pub engine: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MistakeCategory {
    WrongStop,
    MissingRoute,
    ClosedEntrance,
    BadEstimate,
    Other,
}

impl MistakeCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WrongStop => "wrongStop",
            Self::MissingRoute => "missingRoute",
            Self::ClosedEntrance => "closedEntrance",
            Self::BadEstimate => "badEstimate",
            Self::Other => "other",
        }
    }

    pub fn parse_wire(s: &str) -> Option<Self> {
        match s {
            "wrongStop" => Some(Self::WrongStop),
            "missingRoute" => Some(Self::MissingRoute),
            "closedEntrance" => Some(Self::ClosedEntrance),
            "badEstimate" => Some(Self::BadEstimate),
            "other" => Some(Self::Other),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MistakeReport {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route_summary: Option<String>,
    pub category: MistakeCategory,
    pub note: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitNetworkPayload {
    pub version: String,
    pub updated_at: String,
    pub lines: Vec<TransitLine>,
    pub stops: Vec<Stop>,
    pub crowded_hub_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacesPayload {
    pub version: String,
    pub places: Vec<Place>,
    pub featured_place_ids: Vec<String>,
    pub quick_trips: Vec<QuickTrip>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: String,
    pub engine: String,
    pub version: String,
    pub stop_count: usize,
    pub line_count: usize,
    pub place_count: usize,
    pub report_count: u64,
    pub jakarta_hour: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub places_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub places_source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportCreateRequest {
    #[serde(default)]
    pub route_id: Option<String>,
    #[serde(default)]
    pub route_summary: Option<String>,
    pub category: MistakeCategory,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportCreateResponse {
    pub report: MistakeReport,
    pub total_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportCountResponse {
    pub total_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportsListResponse {
    pub reports: Vec<MistakeReport>,
    pub total_count: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceSearchResponse {
    pub query: String,
    pub results: Vec<Place>,
    pub source: String,
    pub unsolved_notice: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorBody {
    pub error: String,
    pub code: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_names_match_typescript_contract() {
        let hours = OperatingHours {
            open: 0.0,
            close: 24.0,
            is_24h: Some(true),
        };
        let v = serde_json::to_value(&hours).expect("serialize hours");
        assert_eq!(v["is24h"], true);

        assert_eq!(
            serde_json::to_string(&TransitMode::OjolMoto).unwrap(),
            "\"ojol_moto\""
        );
        assert_eq!(
            serde_json::to_string(&TransitMode::OjolCar).unwrap(),
            "\"ojol_car\""
        );
        assert_eq!(
            serde_json::to_string(&ConditionId::HeavyBags).unwrap(),
            "\"heavyBags\""
        );
        assert_eq!(
            serde_json::to_string(&RouteTier::CloseAlternative).unwrap(),
            "\"close_alternative\""
        );
        assert_eq!(
            serde_json::to_string(&RuleKey::ConditionConflict).unwrap(),
            "\"conditionConflict\""
        );
        assert_eq!(
            serde_json::to_string(&RouteTag::FewestTransfers).unwrap(),
            "\"fewestTransfers\""
        );
        assert_eq!(
            serde_json::to_string(&MistakeCategory::ClosedEntrance).unwrap(),
            "\"closedEntrance\""
        );
        for (cat, expected) in [
            (PlaceCategory::Kecamatan, "\"kecamatan\""),
            (PlaceCategory::Kelurahan, "\"kelurahan\""),
            (PlaceCategory::Street, "\"street\""),
            (PlaceCategory::Alley, "\"alley\""),
            (PlaceCategory::Poi, "\"poi\""),
        ] {
            assert_eq!(serde_json::to_string(&cat).unwrap(), expected);
        }
    }

    #[test]
    fn localized_text_uses_en_and_id() {
        let txt = LocalizedText::new("Hello", "Halo");
        let v = serde_json::to_value(&txt).expect("serialize localized");
        assert_eq!(v["en"], "Hello");
        assert_eq!(v["id"], "Halo");
    }

    #[test]
    fn preferences_preserves_null_limits() {
        let prefs = Preferences {
            max_walk_meters: 1000,
            allow_ojol_moto: true,
            allow_ojol_car: false,
            max_budget_idr: None,
            max_transfers: None,
        };
        let v = serde_json::to_value(&prefs).expect("serialize prefs");
        assert!(v.get("maxBudgetIdr").is_some_and(|x| x.is_null()));
        assert!(v.get("maxTransfers").is_some_and(|x| x.is_null()));
    }
}
