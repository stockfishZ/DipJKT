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
  | 'neighborhood';

export interface Place {
  id: string;
  name: string;
  aliases: string[];
  category: PlaceCategory;
  district: string;
  coord: Coord;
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
  departureHour?: number;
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
  source: 'curated-starter-v1' | (string & {});
  unsolvedNotice: boolean;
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
