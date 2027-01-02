import { DIPML_TRAFFIC, type DipmlGridCell, type DipmlProfile, type DipmlZone } from '../data/dipmlTraffic';
import {
  filterDkiKecamatanNames,
  KECAMATAN_BY_ID,
  kotaToRegionId,
  nearestKecamatan,
} from '../data/kecamatan';
import {
  JAKARTA_REGION_SHORT_LABEL,
  nearestJakartaRegionId,
  pickRegionSlot,
} from '../lib/liveContext';
import type {
  ConditionId,
  Coord,
  DipmlLegInfo,
  DipmlRouteSummary,
  FloodSeverity,
  FloodZone,
  JakartaRegionId,
  LineTier,
  RegionWeather,
  ReportedWeatherCondition,
  RouteLeg,
  RouteRequest,
  TrafficConfidence,
  TrafficLevel,
  TransitLine,
  TransitMode,
  WeatherAlert,
  WeatherOverride,
  WeatherSource,
} from '../types';
import { haversineMeters } from './geo';

/** Canonical DipML constants — keep 100% identical to `backend/src/dipml.rs`. */
export const DIPML_MIN_MULTIPLIER = 1.0;
export const DIPML_MAX_MULTIPLIER = 2.8;

export const MODE_TRAFFIC_SENSITIVITY = {
  rail: 0.0,
  brt: 0.45,
  cross: 0.85,
  feeder: 0.85,
  mikrotrans: 1.0,
  ojol_car: 1.0,
  ojol_moto: 0.55,
  walk: 0.0,
} as const;

export const PROFILE_TILT = {
  officeWeekend: 0.86,
  hangoutWeekend: 1.22,
  hangoutNight: 1.18,
  balanced: 1.0,
} as const;

export const RAIN_MULTIPLIER_BOOST = {
  heavy: {
    brt: 0.12,
    surface: 0.22,
    ojol_car: 0.2,
    ojol_moto: 0.25,
  },
  light: {
    brt: 0.06,
    surface: 0.12,
    ojol_car: 0.1,
    ojol_moto: 0.12,
  },
} as const;

export const GANJIL_GENAP_SCORE_RISK = 0.08;
export const CFD_ADDED_MINUTES_OJOL = 15;
export const CFD_ADDED_MINUTES_TJ = 6;
export const CFD_OJOL_SCORE_PENALTY = 8;

export const FLOOD_ADDED_MINUTES: Record<FloodSeverity, number> = {
  unknown: 0,
  minor: 5,
  moderate: 14,
  severe: 28,
};

export const FLOOD_SCORE_PENALTY: Record<FloodSeverity, number> = {
  unknown: 0,
  minor: 0,
  moderate: 20,
  severe: 48,
};

export const TRAFFIC_LEVEL_THRESHOLDS = {
  moderate: 1.15,
  heavy: 1.4,
  severe: 1.75,
} as const;

export const HIGH_SPREAD_HEAVY = 1.05;
export const HIGH_SPREAD_SEVERE = 1.1;
export const RAIL_IMMUNE_DISTANCE_SHARE = 0.6;
export const FLOOD_RADIUS_BUFFER_KM = 0.2;
export const STORM_ALERT_EXPOSED_PENALTY = 6;

export const DAY_SHORT_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

export type RainTier = 'none' | 'light' | 'heavy';

export const MAX_WEATHER_OVERRIDES = 5;

export interface DipmlContext {
  dayOfWeek: number; // 0 = Mon .. 6 = Sun (WIB)
  hour: number; // 0..23.99 (WIB)
  hourIndex: number; // 0..23
  periodIndex: number; // 0..7
  hasCustomDepartureHour: boolean;
  userRaining: boolean;
  applyRainDelays: boolean;
  rainTier: RainTier;
  globalLiveRainTier: RainTier;
  liveWeatherUsed: boolean;
  floodZones: FloodZone[];
  regions?: Partial<Record<JakartaRegionId, RegionWeather>>;
  kecamatanWeather?: Record<string, RegionWeather>;
  weatherOverrides?: Record<string, WeatherOverride>;
  hasPerLocationWeather: boolean;
  alerts: WeatherAlert[];
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : v > max ? max : v;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Current Jakarta local clock (UTC+7 / WIB), Mon = 0 .. Sun = 6. */
export function wibNow(): { dayOfWeek: number; hour: number } {
  const shifted = new Date(Date.now() + 7 * 3600 * 1000);
  const dayOfWeek = (shifted.getUTCDay() + 6) % 7;
  const hour = shifted.getUTCHours() + shifted.getUTCMinutes() / 60;
  return { dayOfWeek, hour: round2(hour) };
}

/** Map WIB hour (0..23.99) to Zenodo v2 period index (0..7). */
export function periodIndexForHour(hour: number): number {
  const h = ((hour % 24) + 24) % 24;
  if (h < 6) return 0; // night: 0-6
  if (h < 9) return 1; // morning_peak: 6-9
  if (h < 12) return 2; // morning_offpeak: 9-12
  if (h < 14) return 3; // lunch_hours: 12-14
  if (h < 16) return 4; // afternoon_offpeak: 14-16
  if (h < 19) return 5; // evening_peak: 16-19
  if (h < 22) return 6; // evening_offpeak: 19-22
  return 7; // late_night: 22-24
}

export function isRailMode(mode: TransitMode): boolean {
  return mode === 'mrt' || mode === 'lrt' || mode === 'krl';
}

export function isGanjilGenapHours(dayOfWeek: number, hour: number): boolean {
  if (dayOfWeek < 0 || dayOfWeek > 4) return false;
  const h = ((hour % 24) + 24) % 24;
  return (h >= 6 && h < 10) || (h >= 16 && h < 21);
}

export function isCfdHours(dayOfWeek: number, hour: number): boolean {
  const h = ((hour % 24) + 24) % 24;
  return dayOfWeek === 6 && h >= 6 && h < 10;
}

export function trafficLevelForMultiplier(multiplier: number): TrafficLevel {
  if (multiplier >= TRAFFIC_LEVEL_THRESHOLDS.severe) return 'severe';
  if (multiplier >= TRAFFIC_LEVEL_THRESHOLDS.heavy) return 'heavy';
  if (multiplier >= TRAFFIC_LEVEL_THRESHOLDS.moderate) return 'moderate';
  return 'clear';
}

export function profileTiltFactor(
  profile: DipmlProfile,
  dayOfWeek: number,
  hour: number,
): number {
  const h = ((hour % 24) + 24) % 24;
  let tilt = PROFILE_TILT.balanced;
  if (profile === 'office') {
    if (dayOfWeek === 5 || dayOfWeek === 6) tilt *= PROFILE_TILT.officeWeekend;
  } else if (profile === 'hangout') {
    if (dayOfWeek === 5 || dayOfWeek === 6) tilt *= PROFILE_TILT.hangoutWeekend;
    if ((dayOfWeek === 4 && h >= 19) || (dayOfWeek === 5 && h >= 18)) {
      tilt *= PROFILE_TILT.hangoutNight;
    }
  }
  return tilt;
}

export function modeTrafficSensitivity(mode: TransitMode, tier?: LineTier): number {
  if (isRailMode(mode)) return MODE_TRAFFIC_SENSITIVITY.rail;
  if (mode === 'walk') return MODE_TRAFFIC_SENSITIVITY.walk;
  if (mode === 'mikrotrans') return MODE_TRAFFIC_SENSITIVITY.mikrotrans;
  if (mode === 'ojol_car') return MODE_TRAFFIC_SENSITIVITY.ojol_car;
  if (mode === 'ojol_moto') return MODE_TRAFFIC_SENSITIVITY.ojol_moto;
  if (tier === 'brt') return MODE_TRAFFIC_SENSITIVITY.brt;
  if (tier === 'cross') return MODE_TRAFFIC_SENSITIVITY.cross;
  return MODE_TRAFFIC_SENSITIVITY.feeder;
}

function rainBoostForMode(mode: TransitMode, tier: LineTier | undefined, rainTier: RainTier): number {
  if (rainTier === 'none' || isRailMode(mode) || mode === 'walk') return 0;
  const table = RAIN_MULTIPLIER_BOOST[rainTier];
  if (mode === 'ojol_car') return table.ojol_car;
  if (mode === 'ojol_moto') return table.ojol_moto;
  if (mode === 'tj' && tier === 'brt') return table.brt;
  return table.surface;
}

export function formatHourLabel(hour: number): string {
  const totalMinutes = Math.round((((hour % 24) + 24) % 24) * 60) % (24 * 60);
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function filterActiveWeatherOverrides(
  raw: Record<string, WeatherOverride> | undefined,
  hasCustomDepartureHour: boolean,
  nowMs: number,
): Record<string, WeatherOverride> | undefined {
  if (hasCustomDepartureHour || !raw) return undefined;
  const out: Record<string, WeatherOverride> = {};
  let count = 0;
  for (const [key, ov] of Object.entries(raw)) {
    if (count >= MAX_WEATHER_OVERRIDES) break;
    if (!ov || typeof ov.kecamatanId !== 'string') continue;
    const entry = KECAMATAN_BY_ID.get(ov.kecamatanId);
    if (!entry || entry.isIsland) continue;
    if (ov.kecamatanId !== key) continue;
    if (ov.source !== 'user_vote' && ov.source !== 'community_quorum') continue;
    if (
      ov.condition !== 'dry' &&
      ov.condition !== 'light_rain' &&
      ov.condition !== 'heavy_rain' &&
      ov.condition !== 'thunderstorm'
    ) {
      continue;
    }
    const expMs = Date.parse(ov.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
    out[key] = ov;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function weatherOverrideMeta(condition: ReportedWeatherCondition): {
  conditionLabel: string;
  weatherCode: number;
  isRaining: boolean;
  isHeavyRain: boolean;
} {
  switch (condition) {
    case 'dry':
      return { conditionLabel: 'Clear', weatherCode: 0, isRaining: false, isHeavyRain: false };
    case 'light_rain':
      return { conditionLabel: 'Light Rain', weatherCode: 61, isRaining: true, isHeavyRain: false };
    case 'heavy_rain':
      return { conditionLabel: 'Heavy Rain', weatherCode: 63, isRaining: true, isHeavyRain: true };
    case 'thunderstorm':
      return { conditionLabel: 'Thunderstorm', weatherCode: 95, isRaining: true, isHeavyRain: true };
  }
}

function sourcePriority(source: WeatherSource | undefined): number {
  if (source === 'user_vote') return 3;
  if (source === 'community_quorum') return 2;
  if (source === 'bmkg') return 1;
  return 0;
}

export function buildDipmlContext(
  request: RouteRequest,
  conditions: Set<ConditionId>,
): DipmlContext {
  const now = wibNow();
  const rawDow =
    request.dayOfWeek !== undefined && Number.isFinite(request.dayOfWeek)
      ? Math.floor(request.dayOfWeek)
      : now.dayOfWeek;
  const dayOfWeek = ((rawDow % 7) + 7) % 7;

  const hasCustomDepartureHour =
    request.departureHour !== undefined && Number.isFinite(request.departureHour);
  const rawHour = hasCustomDepartureHour ? request.departureHour! : now.hour;
  const hour = round2(((rawHour % 24) + 24) % 24);
  const hourIndex = Math.min(23, Math.floor(hour));
  const periodIndex = periodIndexForHour(hour);

  const userRaining = conditions.has('raining');
  const applyRainDelays = request.useLiveContext ?? true;
  const regions =
    applyRainDelays && request.regions && Object.keys(request.regions).length > 0
      ? request.regions
      : undefined;
  const kecamatanWeather =
    applyRainDelays && request.kecamatanWeather && Object.keys(request.kecamatanWeather).length > 0
      ? request.kecamatanWeather
      : undefined;
  const weatherOverrides = filterActiveWeatherOverrides(
    request.weatherOverrides,
    hasCustomDepartureHour,
    Date.now(),
  );
  const hasPerLocationWeather = Boolean(regions || kecamatanWeather || weatherOverrides);

  // Flood zones and severe BMKG alerts are safety signals: never hide them when rain delays toggle is off or user votes dry.
  const floodZones = Array.isArray(request.floodZones) ? request.floodZones : [];
  const alerts = Array.isArray(request.alerts) ? request.alerts : [];

  const liveHeavyRain = applyRainDelays && Boolean(request.liveHeavyRain);
  const liveRain = applyRainDelays && Boolean(request.liveRain);
  const globalLiveRainTier: RainTier = liveHeavyRain ? 'heavy' : liveRain ? 'light' : 'none';

  let rainTier: RainTier = 'none';
  let liveWeatherUsed = false;
  if (userRaining) {
    rainTier = 'heavy';
  } else if (!hasPerLocationWeather && applyRainDelays) {
    rainTier = globalLiveRainTier;
    liveWeatherUsed = globalLiveRainTier !== 'none';
  }

  return {
    dayOfWeek,
    hour,
    hourIndex,
    periodIndex,
    hasCustomDepartureHour,
    userRaining,
    applyRainDelays,
    rainTier,
    globalLiveRainTier,
    liveWeatherUsed,
    floodZones,
    regions,
    kecamatanWeather,
    weatherOverrides,
    hasPerLocationWeather,
    alerts,
  };
}

function isInCfdBox(coord: Coord): boolean {
  const b = DIPML_TRAFFIC.cfdBox;
  return (
    coord[0] >= b.minLng &&
    coord[0] <= b.maxLng &&
    coord[1] >= b.minLat &&
    coord[1] <= b.maxLat
  );
}

function lookupGridCell(coord: Coord): DipmlGridCell | undefined {
  const g = DIPML_TRAFFIC.grid;
  const ix = Math.floor((coord[0] - g.minLng) / g.cellSizeDeg);
  const iy = Math.floor((coord[1] - g.minLat) / g.cellSizeDeg);
  return g.cells[`${ix}_${iy}`];
}

function sampleGeometryPoints(geometry: Coord[], maxPoints: number): Coord[] {
  if (geometry.length === 0) return [];
  if (geometry.length === 1) return [geometry[0]];
  if (geometry.length === 2) {
    const steps = Math.max(1, Math.min(8, maxPoints - 1));
    const [a, b] = geometry;
    const pts: Coord[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
    return pts;
  }
  if (geometry.length <= maxPoints) return geometry;
  const out: Coord[] = [];
  const last = geometry.length - 1;
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.round((i / (maxPoints - 1)) * last);
    out.push(geometry[idx]);
  }
  return out;
}

function pointInRing(pt: Coord, ring: [number, number][]): boolean {
  if (ring.length < 3) return false;
  const x = pt[0];
  const y = pt[1];
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygon(pt: Coord, polygon: [number, number][][]): boolean {
  if (polygon.length === 0) return false;
  if (!pointInRing(pt, polygon[0])) return false;
  for (let i = 1; i < polygon.length; i++) {
    if (pointInRing(pt, polygon[i])) return false;
  }
  return true;
}

function floodRank(sev: FloodSeverity | null): number {
  if (sev === 'severe') return 3;
  if (sev === 'moderate') return 2;
  if (sev === 'minor') return 1;
  return 0;
}

function pointHitsFloodZone(pt: Coord, zone: FloodZone): boolean {
  if (zone.polygon && zone.polygon.length > 0 && pointInPolygon(pt, zone.polygon)) {
    return true;
  }
  if (!Number.isFinite(zone.lat) || !Number.isFinite(zone.lng)) return false;
  const maxMeters = Math.max(0, zone.radiusKm + FLOOD_RADIUS_BUFFER_KM) * 1000;
  return haversineMeters(pt, [zone.lng, zone.lat]) <= maxMeters;
}

function detectFloodSeverity(geometry: Coord[], zones: FloodZone[]): FloodSeverity | null {
  if (zones.length === 0 || geometry.length === 0) return null;
  const samples = sampleGeometryPoints(geometry, 16);
  let best: FloodSeverity | null = null;
  let bestRank = -1;

  for (const zone of zones) {
    let hit = false;
    for (const pt of samples) {
      if (pointHitsFloodZone(pt, zone)) {
        hit = true;
        break;
      }
    }
    if (!hit) continue;
    const rank = floodRank(zone.severity);
    if (rank > bestRank) {
      bestRank = rank;
      best = zone.severity;
    }
  }
  return best;
}

function cityMultiplier(zone: DipmlZone, ctx: DipmlContext): number {
  return DIPML_TRAFFIC.cityCurve[zone].dayHourMultiplier[ctx.dayOfWeek][ctx.hourIndex];
}

function cityBaselineDelay(zone: DipmlZone, ctx: DipmlContext): number {
  return DIPML_TRAFFIC.cityCurve[zone].baselineDelayFactor[ctx.dayOfWeek][ctx.hourIndex];
}

function highSpreadForLevel(level: TrafficLevel): number {
  if (level === 'severe') return HIGH_SPREAD_SEVERE;
  if (level === 'heavy') return HIGH_SPREAD_HEAVY;
  return 1.0;
}

function applyRideMultiplier(
  baseLow: number,
  baseHigh: number,
  multiplier: number,
  level: TrafficLevel,
  cfdAdded: number,
  floodAdded: number,
): { low: number; high: number; addedMinutes: number } {
  const highSpread = highSpreadForLevel(level);
  const adjLow = Math.max(baseLow, Math.round(baseLow * multiplier));
  const adjHigh = Math.max(adjLow + 1, Math.round(baseHigh * multiplier * highSpread));
  const trafficAdded = Math.max(0, Math.round((adjLow + adjHigh - (baseLow + baseHigh)) / 2));
  return {
    low: adjLow + cfdAdded + floodAdded,
    high: adjHigh + cfdAdded + floodAdded,
    addedMinutes: trafficAdded + cfdAdded + floodAdded,
  };
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function alertSeverityRank(sev: WeatherAlert['severity']): number {
  if (sev === 'severe') return 3;
  if (sev === 'moderate') return 2;
  return 1;
}

function rainTierRank(tier: RainTier): number {
  if (tier === 'heavy') return 2;
  if (tier === 'light') return 1;
  return 0;
}

function regionRainTier(region: RegionWeather): RainTier {
  if (region.isHeavyRain) return 'heavy';
  if (region.isRaining) return 'light';
  return 'none';
}

function sampleStartMidEnd(geometry: Coord[]): Coord[] {
  if (geometry.length === 0) return [];
  if (geometry.length === 1) return [geometry[0]];
  const start = geometry[0];
  const end = geometry[geometry.length - 1];
  if (geometry.length === 2) {
    return [start, [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2], end];
  }
  const mid = geometry[Math.floor((geometry.length - 1) / 2)];
  return [start, mid, end];
}

interface ResolvedPointWeather {
  kecamatanId: string;
  kecamatanName: string;
  kotaId: JakartaRegionId;
  fromExactKecamatan: boolean;
  source: WeatherSource;
  weather: RegionWeather;
}

function resolvePointWeather(lat: number, lng: number, ctx: DipmlContext): ResolvedPointWeather | null {
  if (!ctx.hasPerLocationWeather) return null;
  const kec = nearestKecamatan(lat, lng);
  const kotaFromKec = kotaToRegionId(kec.kota);

  // Precedence (below legacy conditions.raining): user_vote -> community_quorum -> BMKG kecamatan -> BMKG region -> global liveRain
  const override = !ctx.hasCustomDepartureHour ? ctx.weatherOverrides?.[kec.id] : undefined;
  if (override && (override.source === 'user_vote' || ctx.applyRainDelays)) {
    const meta = weatherOverrideMeta(override.condition);
    const bmkgBase = ctx.kecamatanWeather?.[kec.id] ?? ctx.regions?.[kotaFromKec];
    const rw: RegionWeather = {
      id: kotaFromKec,
      areaName: kec.name,
      lat: kec.lat,
      lng: kec.lng,
      condition: meta.conditionLabel,
      weatherCode: meta.weatherCode,
      tempC: bmkgBase?.tempC ?? null,
      humidityPct: bmkgBase?.humidityPct ?? null,
      isRaining: meta.isRaining,
      isHeavyRain: meta.isHeavyRain,
      observedAt: override.votedAt,
      kecamatanId: kec.id,
      kecamatanName: kec.name,
      kota: kotaFromKec,
      adm4: kec.adm4,
    };
    return {
      kecamatanId: kec.id,
      kecamatanName: kec.name,
      kotaId: kotaFromKec,
      fromExactKecamatan: true,
      source: override.source,
      weather: rw,
    };
  }

  if (!ctx.applyRainDelays) return null;

  const exactBase = ctx.kecamatanWeather?.[kec.id];
  if (exactBase) {
    const rw = ctx.hasCustomDepartureHour ? pickRegionSlot(exactBase, ctx.hour) : exactBase;
    return {
      kecamatanId: kec.id,
      kecamatanName: kec.name,
      kotaId: kotaFromKec,
      fromExactKecamatan: true,
      source: 'bmkg',
      weather: rw,
    };
  }

  const kotaId = ctx.regions ? nearestJakartaRegionId(lat, lng, ctx.regions) : kotaFromKec;
  const kotaBase = ctx.regions?.[kotaId];
  if (kotaBase) {
    const rw = ctx.hasCustomDepartureHour ? pickRegionSlot(kotaBase, ctx.hour) : kotaBase;
    return {
      kecamatanId: kec.id,
      kecamatanName: kec.name,
      kotaId,
      fromExactKecamatan: false,
      source: 'bmkg',
      weather: rw,
    };
  }

  if (ctx.globalLiveRainTier !== 'none') {
    const isHeavy = ctx.globalLiveRainTier === 'heavy';
    return {
      kecamatanId: kec.id,
      kecamatanName: kec.name,
      kotaId: kotaFromKec,
      fromExactKecamatan: false,
      source: 'bmkg',
      weather: {
        id: kotaFromKec,
        areaName: JAKARTA_REGION_SHORT_LABEL[kotaFromKec],
        lat: kec.lat,
        lng: kec.lng,
        condition: isHeavy ? 'Heavy Rain' : 'Light Rain',
        weatherCode: isHeavy ? 63 : 61,
        tempC: null,
        humidityPct: null,
        isRaining: true,
        isHeavyRain: isHeavy,
        observedAt: null,
      },
    };
  }

  return null;
}

interface LegWeatherMeta {
  regionId: JakartaRegionId;
  regionLabel: string;
  kecamatanId: string;
  kecamatanName: string;
  weatherCondition: string;
  weatherCode: number | null;
  tempC: number | null;
  rainTier: RainTier;
  legRaining: boolean;
  legHeavyRain: boolean;
  weatherSource: WeatherSource;
}

function resolveLegWeather(geometry: Coord[], ctx: DipmlContext): LegWeatherMeta | null {
  if (!ctx.hasPerLocationWeather || geometry.length === 0) return null;
  const pts = sampleStartMidEnd(geometry);
  const seen = new Set<string>();
  const resolved: ResolvedPointWeather[] = [];

  for (const pt of pts) {
    const entry = resolvePointWeather(pt[1], pt[0], ctx);
    if (!entry) continue;
    const dedupeKey = `${entry.kecamatanId}|${entry.kotaId}|${entry.source}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    resolved.push(entry);
  }
  if (resolved.length === 0) return null;

  let best = resolved[0];
  let bestRank = rainTierRank(regionRainTier(best.weather));
  let bestSrc = sourcePriority(best.source);
  let worstTier: RainTier = regionRainTier(best.weather);

  for (let i = 1; i < resolved.length; i++) {
    const entry = resolved[i];
    const tier = regionRainTier(entry.weather);
    const r = rainTierRank(tier);
    const src = sourcePriority(entry.source);
    if (r > bestRank || (r === bestRank && src > bestSrc)) {
      best = entry;
      bestRank = r;
      bestSrc = src;
      worstTier = tier;
    }
  }

  return {
    regionId: best.kotaId,
    regionLabel: best.fromExactKecamatan
      ? best.kecamatanName
      : JAKARTA_REGION_SHORT_LABEL[best.kotaId],
    kecamatanId: best.kecamatanId,
    kecamatanName: best.kecamatanName,
    weatherCondition: best.weather.condition,
    weatherCode: best.weather.weatherCode,
    tempC: best.weather.tempC,
    rainTier: worstTier,
    legRaining: bestRank >= 1,
    legHeavyRain: bestRank >= 2,
    weatherSource: best.source,
  };
}

/** Query effective per-segment rain state for geo duration/fare estimators (walk & ojol_car). */
export function getSegmentRainState(
  fromCoord: Coord,
  toCoord: Coord,
  ctx: DipmlContext,
): { raining: boolean; heavyRain: boolean; source?: WeatherSource } {
  if (ctx.userRaining) {
    return { raining: true, heavyRain: true, source: 'user_vote' };
  }
  if (!ctx.applyRainDelays) {
    return { raining: false, heavyRain: false };
  }
  if (ctx.hasPerLocationWeather) {
    const lw = resolveLegWeather([fromCoord, toCoord], ctx);
    if (!lw) return { raining: false, heavyRain: false };
    return {
      raining: lw.legRaining,
      heavyRain: lw.legHeavyRain,
      source: lw.weatherSource,
    };
  }
  return {
    raining: ctx.rainTier !== 'none',
    heavyRain: ctx.rainTier === 'heavy',
    source: ctx.rainTier !== 'none' ? 'bmkg' : undefined,
  };
}

function formatAlertLabel(alert: WeatherAlert, dkiKecamatan: string[]): string {
  const base = alert.event.trim() || alert.title.trim() || 'Storm alert';
  if (dkiKecamatan.length > 0) {
    return `${base} (${dkiKecamatan.slice(0, 2).join(', ')})`;
  }
  return base;
}

function detectStormAlert(
  geometry: Coord[],
  alerts: WeatherAlert[],
): { label: string; rank: number } | null {
  if (alerts.length === 0 || geometry.length === 0) return null;
  const samples = sampleGeometryPoints(geometry, 16);
  const legKecSet = new Set<string>();
  for (const pt of sampleStartMidEnd(geometry)) {
    legKecSet.add(nearestKecamatan(pt[1], pt[0]).name.toUpperCase());
  }

  let bestLabel: string | null = null;
  let bestRank = -1;

  for (const alert of alerts) {
    const dkiKec = filterDkiKecamatanNames(alert.kecamatan);
    let hit = false;

    if (alert.polygons && alert.polygons.length > 0) {
      for (const ring of alert.polygons) {
        if (ring.length < 3) continue;
        for (const pt of samples) {
          if (pointInRing(pt, ring)) {
            hit = true;
            break;
          }
        }
        if (hit) break;
      }
    }

    if (!hit && dkiKec.length > 0) {
      for (const k of dkiKec) {
        if (legKecSet.has(k)) {
          hit = true;
          break;
        }
      }
    }

    if (!hit) continue;
    const rank = alertSeverityRank(alert.severity);
    if (rank > bestRank) {
      bestRank = rank;
      bestLabel = formatAlertLabel(alert, dkiKec);
    }
  }

  return bestLabel !== null ? { label: bestLabel, rank: bestRank } : null;
}

function rainSlowdownNote(rainTier: RainTier, source: WeatherSource | undefined): string {
  if (source === 'user_vote') {
    return rainTier === 'heavy'
      ? 'Heavy rain slowdown (your report)'
      : 'Light rain slowdown (your report)';
  }
  if (source === 'community_quorum') {
    return rainTier === 'heavy'
      ? 'Heavy rain slowdown (community report)'
      : 'Light rain slowdown (community report)';
  }
  if (source === 'bmkg') {
    return rainTier === 'heavy'
      ? 'Live heavy rain slowdown (BMKG)'
      : 'Live rain slowdown (BMKG)';
  }
  return 'Rain slowdown applied';
}

function applyLegWeatherAndAlert(
  dipml: DipmlLegInfo,
  geometry: Coord[],
  ctx: DipmlContext,
  weather: LegWeatherMeta | null,
): void {
  if (weather) {
    dipml.regionId = weather.regionId;
    dipml.regionLabel = weather.regionLabel;
    dipml.kecamatanId = weather.kecamatanId;
    dipml.kecamatanName = weather.kecamatanName;
    dipml.weatherCondition = weather.weatherCondition;
    dipml.weatherCode = weather.weatherCode;
    dipml.tempC = weather.tempC;
    dipml.legRaining = weather.legRaining;
    dipml.legHeavyRain = weather.legHeavyRain;
    dipml.weatherSource = weather.weatherSource;
  } else if (ctx.userRaining) {
    dipml.weatherSource = 'user_vote';
  } else if (ctx.rainTier !== 'none' && ctx.applyRainDelays) {
    dipml.weatherSource = 'bmkg';
  }
  if (ctx.alerts.length > 0) {
    const matched = detectStormAlert(geometry, ctx.alerts);
    dipml.stormAlert = matched ? matched.label : null;
    if (matched) {
      dipml.notes.push(`Storm alert: ${matched.label}`);
    }
  }
}

/** Lightweight road traffic multiplier for Dijkstra edge weights in `searchGraph`. */
export function getLineTrafficMultiplier(
  line: TransitLine,
  ctx: DipmlContext,
  edgeMidCoord?: Coord,
): number {
  if (isRailMode(line.mode) || line.mode === 'walk') return 1.0;

  const profile = DIPML_TRAFFIC.lines[line.id];
  let tilted: number;
  if (profile) {
    const curve = cityMultiplier(profile.zone, ctx);
    const tilt = profileTiltFactor(profile.profile, ctx.dayOfWeek, ctx.hour);
    tilted = clamp(
      profile.delayFactorByPeriod[ctx.periodIndex] * curve * tilt,
      DIPML_MIN_MULTIPLIER,
      DIPML_MAX_MULTIPLIER,
    );
  } else {
    tilted = clamp(cityBaselineDelay('metro', ctx), DIPML_MIN_MULTIPLIER, DIPML_MAX_MULTIPLIER);
  }

  let effectiveRainTier: RainTier = ctx.userRaining
    ? 'heavy'
    : ctx.applyRainDelays
      ? ctx.rainTier
      : 'none';
  if (!ctx.userRaining && ctx.hasPerLocationWeather && edgeMidCoord) {
    const pw = resolvePointWeather(edgeMidCoord[1], edgeMidCoord[0], ctx);
    effectiveRainTier = ctx.applyRainDelays && pw ? regionRainTier(pw.weather) : 'none';
  }

  const sensitivity = modeTrafficSensitivity(line.mode, line.tier);
  let mult = 1.0 + sensitivity * (tilted - 1.0);
  const rainBoost = rainBoostForMode(line.mode, line.tier, effectiveRainTier);
  if (rainBoost > 0) {
    mult = clamp(mult * (1.0 + rainBoost), DIPML_MIN_MULTIPLIER, DIPML_MAX_MULTIPLIER);
  }
  return mult;
}

/** Evaluate full DipML metadata + adjusted ride duration for a single materialized leg. */
export function evaluateLegDipml(
  leg: RouteLeg,
  line: TransitLine | undefined,
  ctx: DipmlContext,
  baseRideLow: number,
  baseRideHigh: number,
  pickupLow = 0,
  pickupHigh = 0,
): { durationMin: [number, number]; dipml: DipmlLegInfo } {
  const mode = leg.mode;
  const legWeather = resolveLegWeather(leg.geometry, ctx);

  // Walk is unaffected by vehicle traffic/flood routing multipliers.
  if (mode === 'walk') {
    const dipml: DipmlLegInfo = {
      multiplier: 1.0,
      addedMinutes: 0,
      jamFactor: 0,
      level: 'clear',
      confidence: 'rail_immune',
      coveragePct: 100,
      isGanjilGenapActive: false,
      isCfdActive: false,
      floodSeverity: null,
      notes: [],
    };
    applyLegWeatherAndAlert(dipml, leg.geometry, ctx, legWeather);
    return {
      durationMin: [baseRideLow + pickupLow, baseRideHigh + pickupHigh],
      dipml,
    };
  }

  // Rail is strictly immune to road congestion, rain traffic slowdown, GG, CFD, and surface floods.
  if (isRailMode(mode)) {
    const dipml: DipmlLegInfo = {
      multiplier: 1.0,
      addedMinutes: 0,
      jamFactor: 0,
      level: 'clear',
      confidence: 'rail_immune',
      coveragePct: 100,
      isGanjilGenapActive: false,
      isCfdActive: false,
      floodSeverity: null,
      notes: ['Rail avoids surface traffic'],
    };
    applyLegWeatherAndAlert(dipml, leg.geometry, ctx, legWeather);
    return {
      durationMin: [baseRideLow + pickupLow, baseRideHigh + pickupHigh],
      dipml,
    };
  }

  const notes: string[] = [];
  let roadMult = 1.0;
  let baseJf = 0;
  let confidence: TrafficConfidence = 'area_estimate';
  let coveragePct = 0;
  let touchesGg = false;
  let touchesCfd = false;

  if (mode === 'ojol_car' || mode === 'ojol_moto') {
    const samples = sampleGeometryPoints(leg.geometry, 5);
    let sumDelay = 0;
    let sumJf = 0;
    let matchedCount = 0;
    let wellSampledCount = 0;

    for (const pt of samples) {
      if (isInCfdBox(pt)) {
        touchesCfd = true;
        touchesGg = true;
      }
      const cell = lookupGridCell(pt);
      if (cell) {
        const zone: DipmlZone = cell.z === 'c' ? 'center' : 'metro';
        const curve = cityMultiplier(zone, ctx);
        const cellDelay = clamp(
          cell.d[ctx.periodIndex] * curve,
          DIPML_MIN_MULTIPLIER,
          DIPML_MAX_MULTIPLIER,
        );
        sumDelay += cellDelay;
        sumJf += clamp(cell.j[ctx.periodIndex] * curve, 0, 10);
        matchedCount += 1;
        if (cell.n >= 2) wellSampledCount += 1;
        if (cell.gg) touchesGg = true;
        if (cell.cfd) touchesCfd = true;
      } else {
        const baseDelay = clamp(
          cityBaselineDelay('metro', ctx),
          DIPML_MIN_MULTIPLIER,
          DIPML_MAX_MULTIPLIER,
        );
        sumDelay += baseDelay;
        sumJf += clamp((baseDelay - 1.0) * 6.0, 0, 10);
      }
    }

    const count = Math.max(1, samples.length);
    roadMult = sumDelay / count;
    baseJf = sumJf / count;
    coveragePct = round1((matchedCount / count) * 100);
    if (matchedCount === count && wellSampledCount >= Math.ceil(count * 0.6)) {
      confidence = 'road_data';
    } else if (matchedCount > 0) {
      confidence = 'partial_road';
    } else {
      confidence = 'area_estimate';
    }
  } else {
    const lp = leg.lineId ? DIPML_TRAFFIC.lines[leg.lineId] : undefined;
    if (lp) {
      const curve = cityMultiplier(lp.zone, ctx);
      const tilt = profileTiltFactor(lp.profile, ctx.dayOfWeek, ctx.hour);
      roadMult = clamp(
        lp.delayFactorByPeriod[ctx.periodIndex] * curve * tilt,
        DIPML_MIN_MULTIPLIER,
        DIPML_MAX_MULTIPLIER,
      );
      baseJf = clamp(lp.jfMeanByPeriod[ctx.periodIndex] * curve * tilt, 0, 10);
      confidence = lp.confidence;
      coveragePct = round1(lp.coveragePct100m);
      touchesCfd = lp.isCfdCorridor;
    } else {
      roadMult = clamp(cityBaselineDelay('metro', ctx), DIPML_MIN_MULTIPLIER, DIPML_MAX_MULTIPLIER);
      baseJf = clamp((roadMult - 1.0) * 6.0, 0, 10);
      confidence = 'area_estimate';
      coveragePct = 0;
    }
    if (!touchesCfd && sampleGeometryPoints(leg.geometry, 9).some(isInCfdBox)) {
      touchesCfd = true;
    }
  }

  let effectiveRainTier: RainTier = ctx.userRaining
    ? 'heavy'
    : ctx.applyRainDelays
      ? ctx.rainTier
      : 'none';
  let effectiveRainSource: WeatherSource | undefined = ctx.userRaining
    ? 'user_vote'
    : ctx.liveWeatherUsed && ctx.applyRainDelays
      ? 'bmkg'
      : undefined;
  if (!ctx.userRaining && legWeather) {
    effectiveRainTier = ctx.applyRainDelays ? legWeather.rainTier : 'none';
    effectiveRainSource = legWeather.weatherSource;
  }

  const sensitivity = modeTrafficSensitivity(mode, line?.tier);
  let mult = 1.0 + sensitivity * (roadMult - 1.0);
  let jf = baseJf * sensitivity;

  const rainBoost =
    ctx.userRaining || ctx.applyRainDelays
      ? rainBoostForMode(mode, line?.tier, effectiveRainTier)
      : 0;
  if (rainBoost > 0) {
    mult = clamp(mult * (1.0 + rainBoost), DIPML_MIN_MULTIPLIER, DIPML_MAX_MULTIPLIER);
    jf = clamp(jf * (1.0 + rainBoost), 0, 10);
    notes.push(rainSlowdownNote(effectiveRainTier, effectiveRainSource));
  }

  const multiplier = round2(clamp(mult, DIPML_MIN_MULTIPLIER, DIPML_MAX_MULTIPLIER));
  const jamFactor = round1(clamp(jf, 0, 10));
  const level = trafficLevelForMultiplier(multiplier);

  const isGanjilGenapActive =
    mode === 'ojol_car' && touchesGg && isGanjilGenapHours(ctx.dayOfWeek, ctx.hour);
  if (isGanjilGenapActive) {
    notes.push('Odd-Even hours — GoCar/GrabCar may reroute or require matching plate');
  }

  const isCfdActive = touchesCfd && isCfdHours(ctx.dayOfWeek, ctx.hour);
  let cfdAdded = 0;
  if (isCfdActive) {
    cfdAdded = mode === 'ojol_car' || mode === 'ojol_moto' ? CFD_ADDED_MINUTES_OJOL : CFD_ADDED_MINUTES_TJ;
    notes.push('Sudirman–Thamrin Car Free Day (06:00–10:00)');
  }

  const floodSeverity = detectFloodSeverity(leg.geometry, ctx.floodZones);
  const floodAdded = floodSeverity ? FLOOD_ADDED_MINUTES[floodSeverity] : 0;
  if (floodSeverity && floodAdded > 0) {
    notes.push(`${capitalize(floodSeverity)} flood zone near path (+${floodAdded} min)`);
  }

  const adjusted = applyRideMultiplier(
    baseRideLow,
    baseRideHigh,
    multiplier,
    level,
    cfdAdded,
    floodAdded,
  );

  const dipml: DipmlLegInfo = {
    multiplier,
    addedMinutes: adjusted.addedMinutes,
    jamFactor,
    level,
    confidence,
    coveragePct,
    isGanjilGenapActive,
    isCfdActive,
    floodSeverity,
    notes,
  };
  applyLegWeatherAndAlert(dipml, leg.geometry, ctx, legWeather);

  return {
    durationMin: [adjusted.low + pickupLow, adjusted.high + pickupHigh],
    dipml,
  };
}

/** Build the route-level DipML summary and extra ranking penalty. */
export function summarizeRouteDipml(
  legs: RouteLeg[],
  ctx: DipmlContext,
  originCoord?: Coord,
  destCoord?: Coord,
): { summary: DipmlRouteSummary; scorePenalty: number } {
  let nonWalkDist = 0;
  let railDist = 0;
  let weightedMultSum = 0;
  let weightedDurSum = 0;
  let addedMinutes = 0;
  let ganjilGenapAffected = false;
  let cfdAffected = false;
  let maxFlood: FloodSeverity | null = null;
  let maxFloodRank = -1;
  let ggScorePenalty = 0;
  let cfdScorePenalty = 0;
  let stormScorePenalty = 0;
  let routeStormAlert: string | null = null;
  let routeStormRank = -1;
  let anyRoadLegRegionRain = false;
  let roadLegRainSource: WeatherSource | undefined;
  let minLegRainRank = Infinity;
  let maxLegRainRank = -1;

  let hasNonWalk = false;
  let allRail = true;
  let anyRoadData = false;
  let allRoadData = true;
  let anyAreaEstimate = false;
  let allAreaEstimate = true;

  for (const leg of legs) {
    const d = leg.dipml;
    if (!d) continue;
    addedMinutes += d.addedMinutes;
    if (d.legRaining !== undefined) {
      const r = d.legHeavyRain ? 2 : d.legRaining ? 1 : 0;
      if (r < minLegRainRank) minLegRainRank = r;
      if (r > maxLegRainRank) maxLegRainRank = r;
    }
    if (d.stormAlert) {
      if (leg.mode === 'walk' || leg.mode === 'ojol_moto') {
        stormScorePenalty += STORM_ALERT_EXPOSED_PENALTY;
      }
      const matchedAlert = detectStormAlert(leg.geometry, ctx.alerts);
      const rank = matchedAlert?.rank ?? 1;
      if (rank > routeStormRank) {
        routeStormRank = rank;
        routeStormAlert = d.stormAlert;
      }
    }
    if (d.isGanjilGenapActive) {
      ganjilGenapAffected = true;
      const avgLegDur = (leg.durationMin[0] + leg.durationMin[1]) / 2;
      ggScorePenalty += avgLegDur * GANJIL_GENAP_SCORE_RISK * 1.35;
    }
    if (d.isCfdActive) {
      cfdAffected = true;
      if (leg.mode === 'ojol_car' || leg.mode === 'ojol_moto') {
        cfdScorePenalty += CFD_OJOL_SCORE_PENALTY;
      }
    }
    if (d.floodSeverity) {
      const r = floodRank(d.floodSeverity);
      if (r > maxFloodRank) {
        maxFloodRank = r;
        maxFlood = d.floodSeverity;
      }
    }

    if (leg.mode === 'walk') continue;
    hasNonWalk = true;
    const avgLegDur = Math.max(1, (leg.durationMin[0] + leg.durationMin[1]) / 2);
    weightedMultSum += d.multiplier * avgLegDur;
    weightedDurSum += avgLegDur;
    nonWalkDist += leg.distanceMeters;

    if (isRailMode(leg.mode)) {
      railDist += leg.distanceMeters;
      allRoadData = false;
      allAreaEstimate = false;
    } else {
      allRail = false;
      if (d.legRaining) {
        anyRoadLegRegionRain = true;
        if (sourcePriority(d.weatherSource) > sourcePriority(roadLegRainSource)) {
          roadLegRainSource = d.weatherSource;
        }
      }
      if (d.confidence === 'road_data') {
        anyRoadData = true;
        allAreaEstimate = false;
      } else if (d.confidence === 'area_estimate') {
        anyAreaEstimate = true;
        allRoadData = false;
      } else {
        allRoadData = false;
        allAreaEstimate = false;
      }
    }
  }

  const weightedMult = weightedDurSum > 0 ? weightedMultSum / weightedDurSum : 1.0;
  const overallLevel = trafficLevelForMultiplier(weightedMult);
  const railImmune = hasNonWalk && railDist > 0 && railDist / Math.max(1, nonWalkDist) >= RAIL_IMMUNE_DISTANCE_SHARE;

  let confidence: TrafficConfidence = 'rail_immune';
  let sourceLabel: DipmlRouteSummary['sourceLabel'] = 'rail_immune';

  if (!hasNonWalk || allRail) {
    confidence = 'rail_immune';
    sourceLabel = 'rail_immune';
  } else if (allRoadData) {
    confidence = 'road_data';
    sourceLabel = 'road_data';
  } else if (allAreaEstimate) {
    confidence = 'area_estimate';
    sourceLabel = 'area_estimate';
  } else if (anyAreaEstimate && !anyRoadData && railDist === 0) {
    confidence = 'partial_road';
    sourceLabel = 'mixed';
  } else {
    confidence = 'partial_road';
    sourceLabel = 'mixed';
  }

  const hasRoadLeg = hasNonWalk && !allRail;
  const rainAdjusted =
    hasRoadLeg &&
    (ctx.userRaining ||
      (ctx.applyRainDelays &&
        (ctx.hasPerLocationWeather ? anyRoadLegRegionRain : ctx.rainTier !== 'none')));
  let rainSource: WeatherSource | undefined;
  if (rainAdjusted) {
    if (ctx.userRaining) {
      rainSource = 'user_vote';
    } else if (ctx.hasPerLocationWeather) {
      rainSource = roadLegRainSource;
    } else if (ctx.liveWeatherUsed) {
      rainSource = 'bmkg';
    }
  }
  const liveWeatherUsed = rainAdjusted && rainSource === 'bmkg';

  let startRegionId: JakartaRegionId | undefined;
  let endRegionId: JakartaRegionId | undefined;
  let startKecamatanId: string | undefined;
  let startKecamatanName: string | undefined;
  let endKecamatanId: string | undefined;
  let endKecamatanName: string | undefined;
  let weatherSplit: boolean | undefined;
  if (ctx.hasPerLocationWeather) {
    const startPw = originCoord ? resolvePointWeather(originCoord[1], originCoord[0], ctx) : null;
    const endPw = destCoord ? resolvePointWeather(destCoord[1], destCoord[0], ctx) : null;
    const firstLegDipml = legs.find((l) => l.dipml?.regionId)?.dipml;
    const lastLegDipml = [...legs].reverse().find((l) => l.dipml?.regionId)?.dipml;
    startRegionId = startPw?.kotaId ?? firstLegDipml?.regionId;
    endRegionId = endPw?.kotaId ?? lastLegDipml?.regionId;
    startKecamatanId = startPw?.kecamatanId ?? firstLegDipml?.kecamatanId;
    startKecamatanName = startPw?.kecamatanName ?? firstLegDipml?.kecamatanName;
    endKecamatanId = endPw?.kecamatanId ?? lastLegDipml?.kecamatanId;
    endKecamatanName = endPw?.kecamatanName ?? lastLegDipml?.kecamatanName;
    const startRank = startPw ? rainTierRank(regionRainTier(startPw.weather)) : -1;
    const endRank = endPw ? rainTierRank(regionRainTier(endPw.weather)) : -1;
    const endpointDiff = startRank >= 0 && endRank >= 0 && startRank !== endRank;
    const legDiff = maxLegRainRank >= 0 && minLegRainRank <= 2 && maxLegRainRank !== minLegRainRank;
    weatherSplit = endpointDiff || legDiff;
  }

  const cityBase = cityBaselineDelay('center', ctx);
  const dayLabel = DAY_SHORT_NAMES[ctx.dayOfWeek];
  const timeLabel = formatHourLabel(ctx.hour);
  const highlights: string[] = [];

  if (routeStormAlert) {
    highlights.push(`Storm alert: ${routeStormAlert}`);
  }
  if ((maxFlood === 'severe' || maxFlood === 'moderate') && highlights.length < 2) {
    highlights.push(`${capitalize(maxFlood)} flood zone on path (+${FLOOD_ADDED_MINUTES[maxFlood]} min)`);
  }
  if (cfdAffected && highlights.length < 2) {
    highlights.push('Car Free Day corridor (06:00–10:00)');
  }
  if (railImmune && cityBase >= TRAFFIC_LEVEL_THRESHOLDS.heavy && highlights.length < 2) {
    highlights.push('Rail avoids surface jam');
  } else if (
    (overallLevel === 'heavy' || overallLevel === 'severe') &&
    addedMinutes > 0 &&
    highlights.length < 2
  ) {
    highlights.push(
      `${capitalize(overallLevel)} ${dayLabel} ${timeLabel} traffic (+${addedMinutes} min)`,
    );
  }
  if (ganjilGenapAffected && highlights.length < 2) {
    highlights.push('Odd-Even hours (GoCar/GrabCar)');
  }
  if (rainAdjusted && highlights.length < 2) {
    if (rainSource === 'user_vote') {
      highlights.push('Rain-adjusted (your report)');
    } else if (rainSource === 'community_quorum') {
      highlights.push('Rain-adjusted (community report)');
    } else if (liveWeatherUsed) {
      highlights.push('Live BMKG rain adjustment');
    } else {
      highlights.push('Rain-adjusted road time');
    }
  }

  const floodPenalty = maxFlood ? FLOOD_SCORE_PENALTY[maxFlood] : 0;
  const scorePenalty = ggScorePenalty + cfdScorePenalty + floodPenalty + stormScorePenalty;

  const summary: DipmlRouteSummary = {
    dayOfWeek: ctx.dayOfWeek,
    departureHour: ctx.hour,
    overallLevel,
    confidence,
    addedMinutes,
    railImmune,
    ganjilGenapAffected,
    cfdAffected,
    floodSeverity: maxFlood,
    rainAdjusted,
    liveWeatherUsed,
    ...(rainSource ? { rainSource } : {}),
    sourceLabel,
    highlights: highlights.slice(0, 2),
  };
  if (ctx.hasPerLocationWeather) {
    summary.startRegionId = startRegionId;
    summary.endRegionId = endRegionId;
    summary.startKecamatanId = startKecamatanId;
    summary.startKecamatanName = startKecamatanName;
    summary.endKecamatanId = endKecamatanId;
    summary.endKecamatanName = endKecamatanName;
    summary.weatherSplit = weatherSplit;
  }
  if (ctx.alerts.length > 0) {
    summary.stormAlert = routeStormAlert;
  }

  return {
    summary,
    scorePenalty,
  };
}

/** Check whether a road line intersects the Sudirman-Thamrin CFD box (for graph search cost). */
export function isLineCfdActive(line: TransitLine, ctx: DipmlContext): boolean {
  if (isRailMode(line.mode) || line.mode === 'walk') return false;
  if (!isCfdHours(ctx.dayOfWeek, ctx.hour)) return false;
  return Boolean(DIPML_TRAFFIC.lines[line.id]?.isCfdCorridor);
}

/** Check whether a line's route polyline overlaps any active flood zone (for graph search cost). */
export function lineMaxFloodPenalty(line: TransitLine, ctx: DipmlContext): number {
  if (isRailMode(line.mode) || line.mode === 'walk' || ctx.floodZones.length === 0) return 0;
  const path = line.paths[0];
  if (!path || path.length === 0) return 0;
  const sev = detectFloodSeverity(path, ctx.floodZones);
  return sev ? FLOOD_SCORE_PENALTY[sev] : 0;
}
