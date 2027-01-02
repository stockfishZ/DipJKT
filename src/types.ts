export type Lang = 'en' | 'id';

export type TransitMode =
  | 'walk'
  | 'mrt'
  | 'lrt'
  | 'krl'
  | 'tj'
  | 'mikrotrans'
  | 'ojol_moto'
  | 'ojol_car';

export type NetworkMode = Exclude<TransitMode, 'walk' | 'ojol_moto' | 'ojol_car'>;

export type ConditionId = 'raining' | 'heavyBags' | 'inHurry' | 'avoidCrowds';

/** GeoJSON coordinate tuple: [longitude, latitude] */
export type Coord = [number, number];

export interface LocalizedText {
  en: string;
  id: string;
}

export interface Stop {
  id: string;
  name: string;
  mode: TransitMode;
  coord: Coord;
  district: string;
  lineIds: string[];
  isInterchange?: boolean;
}

export interface OperatingHours {
  /** Opening hour in 24h local Jakarta time (WIB), e.g. 5 */
  open: number;
  /** Closing hour in 24h local Jakarta time (WIB), e.g. 23 or 24 */
  close: number;
  is24h?: boolean;
}

export type LineTier = 'rail' | 'brt' | 'cross' | 'feeder' | 'mikrotrans';

export interface TransitLine {
  id: string;
  code: string;
  name: string;
  mode: TransitMode;
  color: string;
  tier?: LineTier;
  source?: string;
  isLoop?: boolean;
  oneWay?: boolean;
  operatingHours: OperatingHours;
  headwayMin: [number, number];
  baseFareIdr: number;
  farePerKmIdr?: number;
  paths: Coord[][];
  stopIds: string[];
  directionNote?: LocalizedText;
}

export type PlaceCategory =
  | 'station'
  | 'mall'
  | 'campus'
  | 'office'
  | 'landmark'
  | 'neighborhood'
  | 'kecamatan'
  | 'kelurahan'
  | 'street'
  | 'alley'
  | 'poi';

export interface Place {
  id: string;
  name: string;
  aliases: string[];
  category: PlaceCategory;
  district: string;
  coord: Coord;
  subArea?: string;
  source?: string;
}

export interface Preferences {
  maxWalkMeters: number;
  allowOjolMoto: boolean;
  allowOjolCar: boolean;
  maxBudgetIdr: number | null;
  maxTransfers: number | null;
}

export interface RouteEndpoint {
  label: string;
  coord: Coord;
  placeId?: string;
  isPinDrop?: boolean;
}

export interface RouteRequest {
  origin: RouteEndpoint;
  destination: RouteEndpoint;
  preferences: Preferences;
  conditions: ConditionId[];
  /** Day of week in WIB (0 = Mon .. 6 = Sun). Omit for live "Now". */
  dayOfWeek?: number;
  /** Departure hour in WIB (0..23.99). Omit for live "Now". */
  departureHour?: number;
  /** Whether to incorporate live BMKG rain delays when supplied (default true). Flood zones and explicit user votes stay active. */
  useLiveContext?: boolean;
  liveRain?: boolean;
  liveHeavyRain?: boolean;
  floodZones?: FloodZone[];
  regions?: Record<JakartaRegionId, RegionWeather>;
  kecamatanWeather?: Record<string, RegionWeather>;
  alerts?: WeatherAlert[];
  /** Explicit per-kecamatan weather overrides (user votes or active community quorum). */
  weatherOverrides?: Record<string, WeatherOverride>;
}

export type ReportedWeatherCondition =
  | 'dry'
  | 'light_rain'
  | 'heavy_rain'
  | 'thunderstorm';

export type WeatherSource = 'bmkg' | 'user_vote' | 'community_quorum';

export interface WeatherOverride {
  kecamatanId: string;
  condition: ReportedWeatherCondition;
  source: 'user_vote' | 'community_quorum';
  votedAt: string;
  expiresAt: string;
}

export interface WeatherVoteCounts {
  dry: number;
  lightRain: number;
  heavyRain: number;
  thunderstorm: number;
}

export interface KecamatanWeatherConsensus {
  kecamatanId: string;
  kecamatanName: string;
  totalVotes: number;
  counts: WeatherVoteCounts;
  leadingCondition?: ReportedWeatherCondition | null;
  leadingVotes: number;
  quorumMet: boolean;
  overrideApplied: boolean;
  windowMinutes: number;
  expiresAt?: string | null;
}

export interface WeatherVoteRequest {
  kecamatanId: string;
  accurate: boolean;
  reportedCondition: ReportedWeatherCondition;
  predictedCondition?: string | null;
  voterToken: string;
  withdraw?: boolean;
}

export interface WeatherVoteResponse {
  saved: boolean;
  kecamatanId: string;
  kecamatanName: string;
  accurate?: boolean | null;
  reportedCondition?: ReportedWeatherCondition | null;
  expiresAt?: string | null;
  consensus: KecamatanWeatherConsensus;
}

export interface LocalWeatherVote {
  kecamatanId: string;
  kecamatanName: string;
  kota: JakartaRegionId;
  accurate: boolean;
  condition: ReportedWeatherCondition;
  predictedCondition: string | null;
  source: 'user_vote';
  votedAt: string;
  expiresAt: string;
  syncState: 'pending' | 'shared' | 'local_only';
}

export type LocalWeatherVoteMap = Record<string, LocalWeatherVote>;

export interface RouteChangeDiff {
  noticeKind: 'accurate_ack' | 'updated' | 'still_best' | 'reverted';
  changed: boolean;
  topPickChanged: boolean;
  orderChanged: boolean;
  modeSwapped: { from: TransitMode; to: TransitMode } | null;
  pinnedRank: { from: number; to: number | null } | null;
  pinnedEtaDeltaMin: number | null;
  topEtaDeltaMin: number | null;
}

export type JakartaRegionId = 'pusat' | 'selatan' | 'barat' | 'timur' | 'utara';

export interface RegionForecastSlot {
  localDatetime: string;
  hourWib: number;
  condition: string;
  weatherCode: number | null;
  tempC: number | null;
  humidityPct: number | null;
  isRaining: boolean;
  isHeavyRain: boolean;
}

export interface RegionWeather {
  id: JakartaRegionId;
  areaName: string;
  lat: number;
  lng: number;
  condition: string;
  weatherCode: number | null;
  tempC: number | null;
  humidityPct: number | null;
  isRaining: boolean;
  isHeavyRain: boolean;
  observedAt: string | null;
  slots?: RegionForecastSlot[];
  kecamatanId?: string;
  kecamatanName?: string;
  kota?: JakartaRegionId;
  adm4?: string;
}

export interface WeatherAlert {
  id: string;
  title: string;
  severity: 'minor' | 'moderate' | 'severe';
  event: string;
  kecamatan: string[];
  expiresAt: string | null;
  /** Polygon rings in [lng, lat] order. */
  polygons?: [number, number][][];
  primaryKecamatan?: string[];
  spreadKecamatan?: string[];
  affectedKota?: JakartaRegionId[];
}

export type TrafficLevel = 'clear' | 'moderate' | 'heavy' | 'severe';

export type TrafficConfidence =
  | 'road_data'
  | 'partial_road'
  | 'area_estimate'
  | 'rail_immune';

export type FloodSeverity = 'unknown' | 'minor' | 'moderate' | 'severe';

export interface FloodZone {
  id: string;
  name: string;
  severity: FloodSeverity;
  lat: number;
  lng: number;
  radiusKm: number;
  /** Optional GeoJSON-style rings in [lng, lat] order. */
  polygon?: [number, number][][];
}

export interface LiveWeather {
  available: boolean;
  provider: 'BMKG';
  areaName: string;
  condition: string;
  weatherCode: number | null;
  tempC: number | null;
  humidityPct: number | null;
  isRaining: boolean;
  isHeavyRain: boolean;
  observedAt: string | null;
  attribution: string;
}

export interface LiveFloods {
  available: boolean;
  provider: 'PetaBencana.id';
  activeCount: number;
  maxSeverity: FloodSeverity;
  zones: FloodZone[];
  attribution: string;
}

export interface LiveContext {
  source: 'backend' | 'direct' | 'offline';
  fetchedAt: string | null;
  weather: LiveWeather | null;
  floods: LiveFloods | null;
  regions?: Record<JakartaRegionId, RegionWeather>;
  kecamatanWeather?: Record<string, RegionWeather>;
  alerts?: WeatherAlert[];
  communityWeather?: Record<string, KecamatanWeatherConsensus>;
  errors?: string[];
}

export interface DipmlLegInfo {
  multiplier: number;
  addedMinutes: number;
  jamFactor: number;
  level: TrafficLevel;
  confidence: TrafficConfidence;
  coveragePct: number;
  isGanjilGenapActive: boolean;
  isCfdActive: boolean;
  floodSeverity: FloodSeverity | null;
  notes: string[];
  regionId?: JakartaRegionId;
  regionLabel?: string;
  kecamatanId?: string;
  kecamatanName?: string;
  weatherCondition?: string;
  weatherCode?: number | null;
  tempC?: number | null;
  legRaining?: boolean;
  legHeavyRain?: boolean;
  weatherSource?: WeatherSource;
  stormAlert?: string | null;
}

export interface DipmlRouteSummary {
  dayOfWeek: number;
  departureHour: number;
  overallLevel: TrafficLevel;
  confidence: TrafficConfidence;
  addedMinutes: number;
  railImmune: boolean;
  ganjilGenapAffected: boolean;
  cfdAffected: boolean;
  floodSeverity: FloodSeverity | null;
  rainAdjusted: boolean;
  liveWeatherUsed: boolean;
  rainSource?: WeatherSource;
  sourceLabel: 'road_data' | 'mixed' | 'area_estimate' | 'rail_immune';
  highlights: string[];
  startRegionId?: JakartaRegionId;
  endRegionId?: JakartaRegionId;
  startKecamatanId?: string;
  startKecamatanName?: string;
  endKecamatanId?: string;
  endKecamatanName?: string;
  weatherSplit?: boolean;
  stormAlert?: string | null;
}

export interface DeepLink {
  gojek: string;
  grab: string;
  targetLabel: string;
}

export interface RouteLeg {
  id: string;
  mode: TransitMode;
  lineId?: string;
  lineCode?: string;
  lineName?: string;
  color: string;
  fromName: string;
  toName: string;
  stopCount?: number;
  distanceMeters: number;
  durationMin: [number, number];
  waitMin?: [number, number];
  fareIdr: [number, number];
  geometry: Coord[];
  isHailAnywhere?: boolean;
  directionHint?: LocalizedText;
  lowConfidenceWait?: boolean;
  closedWarning?: boolean;
  deepLink?: DeepLink;
  dipml?: DipmlLegInfo;
}

export type RuleKey =
  | 'maxWalk'
  | 'ojolMoto'
  | 'ojolCar'
  | 'maxBudget'
  | 'maxTransfers'
  | 'conditionConflict'
  | 'nightService';

export interface RuleViolation {
  rule: RuleKey;
  severity: 'soft' | 'hard';
  deltaValue?: number;
  summary: LocalizedText;
}

export type RouteTier = 'best_match' | 'close_alternative' | 'fallback';

export type RouteTag = 'fastest' | 'cheapest' | 'leastWalk' | 'fewestTransfers';

export interface RouteOption {
  id: string;
  tier: RouteTier;
  legs: RouteLeg[];
  totalDurationMin: [number, number];
  totalFareIdr: [number, number];
  totalWalkMeters: number;
  transfers: number;
  violations: RuleViolation[];
  tags: RouteTag[];
  score: number;
  summaryNote?: LocalizedText;
  dipml?: DipmlRouteSummary;
}

export interface RouteResponse {
  request: RouteRequest;
  routes: RouteOption[];
  conflictNotes: LocalizedText[];
  isAfterHours: boolean;
  generatedAt: string;
  engine: 'mock-client-v1' | 'rust-axum-v1';
}

export interface QuickTrip {
  id: string;
  origin: RouteEndpoint;
  destination: RouteEndpoint;
  label: LocalizedText;
  tag: LocalizedText;
}

export type MistakeCategory =
  | 'wrongStop'
  | 'missingRoute'
  | 'closedEntrance'
  | 'badEstimate'
  | 'other';

export interface MistakeReport {
  id: string;
  routeId?: string;
  routeSummary?: string;
  category: MistakeCategory;
  note: string;
  createdAt: string;
}

/* --- Canonical REST API wire types (shared with Rust/Axum backend) --- */

export interface ApiErrorBody {
  error: string;
  code: string;
}

export interface HealthResponse {
  status: 'ok';
  engine: 'rust-axum-v1';
  version: string;
  stopCount: number;
  lineCount: number;
  placeCount: number;
  reportCount: number;
  jakartaHour: number;
  placesCount?: number;
  placesSource?: string;
}

export interface TransitNetworkPayload {
  version: string;
  updatedAt: string;
  lines: TransitLine[];
  stops: Stop[];
  crowdedHubIds: string[];
}

export interface PlacesPayload {
  version: string;
  places: Place[];
  featuredPlaceIds: string[];
  quickTrips: QuickTrip[];
}

export interface PlaceSearchResponse {
  query: string;
  results: Place[];
  source:
    | 'curated-starter-v1'
    | 'curated-layer1-v2'
    | 'jakarta-fts5-v1'
    | (string & {});
  unsolvedNotice: boolean;
  totalCount?: number;
}

export interface ReportCreateRequest {
  routeId?: string;
  routeSummary?: string;
  category: MistakeCategory;
  note: string;
}

export interface ReportCreateResponse {
  report: MistakeReport;
  totalCount: number;
}

export interface ReportCountResponse {
  totalCount: number;
}

export interface ReportsListResponse {
  reports: MistakeReport[];
  totalCount: number;
}
