import {
  collectRouteKecamatanIds,
  filterDkiKecamatanNames,
  KECAMATAN_BY_ID,
} from '../data/kecamatan';
import type {
  FloodSeverity,
  FloodZone,
  JakartaRegionId,
  LiveContext,
  LiveFloods,
  LiveWeather,
  RegionWeather,
  WeatherAlert,
} from '../types';
import { haversineMeters } from '../engine/geo';

export interface JakartaRegionMeta {
  id: JakartaRegionId;
  areaName: string;
  shortLabel: string;
  adm4: string;
  lat: number;
  lng: number;
}

/** Canonical 5 Jakarta BMKG regions (keep 100% identical to `backend/src/live_context.rs`). */
export const JAKARTA_REGIONS: ReadonlyArray<JakartaRegionMeta> = [
  { id: 'pusat', areaName: 'Jakarta Pusat', shortLabel: 'Central Jakarta', adm4: '31.71.03.1001', lat: -6.1647, lng: 106.8454 },
  { id: 'selatan', areaName: 'Jakarta Selatan', shortLabel: 'South Jakarta', adm4: '31.74.01.1001', lat: -6.2338, lng: 106.8555 },
  { id: 'barat', areaName: 'Jakarta Barat', shortLabel: 'West Jakarta', adm4: '31.73.01.1001', lat: -6.1387, lng: 106.7238 },
  { id: 'timur', areaName: 'Jakarta Timur', shortLabel: 'East Jakarta', adm4: '31.75.01.1001', lat: -6.2117, lng: 106.869 },
  { id: 'utara', areaName: 'Jakarta Utara', shortLabel: 'North Jakarta', adm4: '31.72.01.1001', lat: -6.122, lng: 106.8 },
];

export const JAKARTA_REGION_SHORT_LABEL: Readonly<Record<JakartaRegionId, string>> = {
  pusat: 'Central Jakarta',
  selatan: 'South Jakarta',
  barat: 'West Jakarta',
  timur: 'East Jakarta',
  utara: 'North Jakarta',
};

const SLOT_MATCH_MAX_HOURS = 1.5;

/** Pick the nearest Jakarta administrative weather region for a [lat, lng] point. */
export function nearestJakartaRegionId(
  lat: number,
  lng: number,
  regions?: Partial<Record<JakartaRegionId, RegionWeather>>,
): JakartaRegionId {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return 'pusat';

  let bestId: JakartaRegionId = 'pusat';
  let bestDist = Infinity;
  let checkedAny = false;

  for (const meta of JAKARTA_REGIONS) {
    const provided = regions?.[meta.id];
    if (regions && !provided) continue;
    const rLat = provided && Number.isFinite(provided.lat) ? provided.lat : meta.lat;
    const rLng = provided && Number.isFinite(provided.lng) ? provided.lng : meta.lng;
    const dist = haversineMeters([lng, lat], [rLng, rLat]);
    checkedAny = true;
    if (dist < bestDist) {
      bestDist = dist;
      bestId = meta.id;
    }
  }

  if (!checkedAny) {
    for (const meta of JAKARTA_REGIONS) {
      const dist = haversineMeters([lng, lat], [meta.lng, meta.lat]);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = meta.id;
      }
    }
  }

  return bestId;
}

/**
 * Pick the nearest forecast slot when a custom WIB departure hour is within ±1.5h of a slot.
 * Falls back to the region's current reading otherwise.
 */
export function pickRegionSlot(region: RegionWeather, targetHour: number): RegionWeather {
  const slots = region.slots;
  if (!Array.isArray(slots) || slots.length === 0 || !Number.isFinite(targetHour)) {
    return region;
  }

  const h = ((targetHour % 24) + 24) % 24;
  let best = slots[0];
  let bestDiff = Infinity;

  for (const slot of slots) {
    if (!Number.isFinite(slot.hourWib)) continue;
    const rawDiff = Math.abs((((slot.hourWib % 24) + 24) % 24) - h);
    const diff = Math.min(rawDiff, 24 - rawDiff);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = slot;
    }
  }

  if (bestDiff > SLOT_MATCH_MAX_HOURS) {
    return region;
  }

  return {
    ...region,
    condition: best.condition,
    weatherCode: best.weatherCode,
    tempC: best.tempC,
    humidityPct: best.humidityPct,
    isRaining: best.isRaining,
    isHeavyRain: best.isHeavyRain,
    observedAt: best.localDatetime,
  };
}

export const LIVE_CONTEXT_CACHE_KEY = 'dipjkt_live_ctx_v1';
export const LIVE_CONTEXT_TTL_MS = 15 * 60 * 1000;
export const MAX_FLOOD_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 60 * 60 * 1000;
const OFFLINE_CACHE_TTL_MS = 2 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 6000;
const DEFAULT_ADM4 = '31.71.03.1001'; // Kemayoran / Jakarta Pusat

const BMKG_BASE_URL = 'https://api.bmkg.go.id/publik/prakiraan-cuaca';
const PETABENCANA_FLOODS_URL = 'https://data.petabencana.id/floods?admin=ID-JK&minimum_state=1';

let memoryCache: LiveContext | null = null;

function isBrowserStorageAvailable(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function readStoredCache(): LiveContext | null {
  if (memoryCache) return memoryCache;
  if (!isBrowserStorageAvailable()) return null;
  try {
    const raw = window.localStorage.getItem(LIVE_CONTEXT_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LiveContext;
    if (parsed && typeof parsed === 'object' && typeof parsed.source === 'string') {
      memoryCache = parsed;
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function writeCache(ctx: LiveContext): void {
  memoryCache = ctx;
  if (!isBrowserStorageAvailable()) return;
  try {
    window.localStorage.setItem(LIVE_CONTEXT_CACHE_KEY, JSON.stringify(ctx));
  } catch {
    // Ignore quota or private-mode errors silently.
  }
}

function isCacheFresh(ctx: LiveContext): boolean {
  if (!ctx.fetchedAt) return false;
  const ts = Date.parse(ctx.fetchedAt);
  if (!Number.isFinite(ts)) return false;
  const age = Date.now() - ts;
  if (age < 0) return false;
  const ttl = ctx.source === 'offline' ? OFFLINE_CACHE_TTL_MS : LIVE_CONTEXT_TTL_MS;
  return age < ttl;
}

/** Return the cached LiveContext immediately if available (even if stale), else null. */
export function loadCachedLiveContext(): LiveContext | null {
  return readStoredCache();
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController();
  let timedOut = false;

  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new Error('Request aborted');
    }
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }

  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('json')) {
      throw new Error('Non-JSON response');
    }
    return await res.json();
  } catch (err) {
    if (timedOut) throw new Error('Request timed out');
    throw err instanceof Error ? err : new Error('Network error');
  } finally {
    globalThis.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onAbort);
    }
  }
}

interface BmkgSlot {
  datetime?: string;
  local_datetime?: string;
  t?: number;
  hu?: number;
  weather?: number;
  weather_desc?: string;
  weather_desc_en?: string;
}

interface BmkgPayload {
  lokasi?: {
    kotkab?: string;
    kecamatan?: string;
    desa?: string;
  };
  data?: Array<{
    cuaca?: BmkgSlot[][];
  }>;
}

function cleanAreaName(raw?: string): string {
  if (!raw) return 'Jakarta Pusat';
  return raw.replace(/^Kota Adm\.\s*/i, '').trim() || 'Jakarta';
}

function parseBmkgWeather(raw: unknown): LiveWeather {
  const payload = raw as BmkgPayload;
  const areaName = cleanAreaName(
    payload?.lokasi?.kotkab || payload?.lokasi?.kecamatan || payload?.lokasi?.desa,
  );
  const buckets = payload?.data?.[0]?.cuaca ?? [];
  const slots: BmkgSlot[] = [];
  for (const dayBucket of buckets) {
    if (Array.isArray(dayBucket)) {
      for (const s of dayBucket) {
        if (s && typeof s === 'object') slots.push(s);
      }
    }
  }

  if (slots.length === 0) {
    throw new Error('BMKG payload missing forecast slots');
  }

  const nowMs = Date.now();
  let chosen = slots[0];
  let bestDiff = Infinity;
  for (const slot of slots) {
    const dt = slot.datetime ? Date.parse(slot.datetime) : NaN;
    if (!Number.isFinite(dt)) continue;
    const diff = Math.abs(dt - nowMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      chosen = slot;
    }
  }

  const weatherCode =
    typeof chosen.weather === 'number' && Number.isFinite(chosen.weather)
      ? chosen.weather
      : null;
  const descEn = typeof chosen.weather_desc_en === 'string' ? chosen.weather_desc_en.trim() : '';
  const descId = typeof chosen.weather_desc === 'string' ? chosen.weather_desc.trim() : '';
  const condition = descEn || descId || 'Unknown';
  const combinedDesc = `${descEn} ${descId}`.toLowerCase();

  const isHeavyRain =
    weatherCode === 63 ||
    weatherCode === 95 ||
    weatherCode === 97 ||
    /heavy rain|thunder|lebat|petir/.test(combinedDesc);
  const isRaining =
    isHeavyRain ||
    weatherCode === 60 ||
    weatherCode === 61 ||
    weatherCode === 80 ||
    /rain|shower|drizzle|hujan|gerimis/.test(combinedDesc);

  return {
    available: true,
    provider: 'BMKG',
    areaName,
    condition,
    weatherCode,
    tempC: typeof chosen.t === 'number' && Number.isFinite(chosen.t) ? chosen.t : null,
    humidityPct: typeof chosen.hu === 'number' && Number.isFinite(chosen.hu) ? chosen.hu : null,
    isRaining,
    isHeavyRain,
    observedAt: chosen.local_datetime || chosen.datetime || null,
    attribution: 'BMKG',
  };
}

interface TopoGeometry {
  type?: string;
  arcs?: unknown;
  properties?: {
    area_id?: string | number;
    geom_id?: string | number;
    area_name?: string;
    parent_name?: string;
    state?: number;
    last_updated?: string;
  };
}

interface TopoPayload {
  statusCode?: number;
  result?: {
    transform?: {
      scale: [number, number];
      translate: [number, number];
    };
    arcs?: number[][][];
    objects?: {
      output?: {
        geometries?: TopoGeometry[];
      };
    };
  };
}

function severityFromState(state?: number): FloodSeverity {
  if (state === 4) return 'severe';
  if (state === 3) return 'moderate';
  if (state === 2) return 'minor';
  return 'unknown';
}

function severityRank(sev: FloodSeverity): number {
  if (sev === 'severe') return 3;
  if (sev === 'moderate') return 2;
  if (sev === 'minor') return 1;
  return 0;
}

function decodeArc(
  arcIndex: number,
  rawArcs: number[][][],
  transform?: { scale: [number, number]; translate: [number, number] },
): [number, number][] {
  const reversed = arcIndex < 0;
  const idx = reversed ? ~arcIndex : arcIndex;
  const arc = rawArcs[idx];
  if (!Array.isArray(arc)) return [];

  let x = 0;
  let y = 0;
  const coords: [number, number][] = arc.map((pt) => {
    if (transform) {
      x += pt[0];
      y += pt[1];
      return [
        x * transform.scale[0] + transform.translate[0],
        y * transform.scale[1] + transform.translate[1],
      ];
    }
    return [pt[0], pt[1]];
  });

  if (reversed) coords.reverse();
  return coords;
}

function decodeRing(
  arcIndices: number[],
  rawArcs: number[][][],
  transform?: { scale: [number, number]; translate: [number, number] },
): [number, number][] {
  const ring: [number, number][] = [];
  for (const arcIdx of arcIndices) {
    const seg = decodeArc(arcIdx, rawArcs, transform);
    for (let i = 0; i < seg.length; i++) {
      if (i === 0 && ring.length > 0) continue;
      ring.push(seg[i]);
    }
  }
  return ring;
}

function computeRingCentroidAndRadius(ring: [number, number][]): {
  lng: number;
  lat: number;
  radiusKm: number;
} {
  if (ring.length === 0) return { lng: 106.8456, lat: -6.2088, radiusKm: 0.25 };
  const uniqueCount =
    ring.length > 1 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1]
      ? ring.length - 1
      : ring.length;

  let sumLng = 0;
  let sumLat = 0;
  for (let i = 0; i < uniqueCount; i++) {
    sumLng += ring[i][0];
    sumLat += ring[i][1];
  }
  const lng = sumLng / uniqueCount;
  const lat = sumLat / uniqueCount;

  let maxMeters = 0;
  for (let i = 0; i < uniqueCount; i++) {
    const d = haversineMeters([lng, lat], ring[i]);
    if (d > maxMeters) maxMeters = d;
  }

  return {
    lng: Math.round(lng * 1e6) / 1e6,
    lat: Math.round(lat * 1e6) / 1e6,
    radiusKm: Math.max(0.25, Math.round((maxMeters / 1000) * 100) / 100),
  };
}

function isFreshFloodTimestamp(raw: unknown, nowMs: number): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return false;
  const ageMs = nowMs - ts;
  return ageMs >= -MAX_FUTURE_SKEW_MS && ageMs <= MAX_FLOOD_AGE_MS;
}

function parsePetaBencanaFloods(raw: unknown): LiveFloods {
  const payload = raw as TopoPayload;
  if (typeof payload?.statusCode === 'number' && payload.statusCode >= 400) {
    throw new Error(`PetaBencana status ${payload.statusCode}`);
  }
  const result = payload?.result;
  const geometries = result?.objects?.output?.geometries;
  const arcs = result?.arcs ?? [];
  const transform = result?.transform;

  if (!Array.isArray(geometries)) {
    throw new Error('PetaBencana payload missing geometries');
  }

  const nowMs = Date.now();
  const zones: FloodZone[] = [];
  let maxSeverity: FloodSeverity = 'unknown';

  geometries.forEach((geom, idx) => {
    const props = geom?.properties ?? {};
    if (!isFreshFloodTimestamp(props.last_updated, nowMs)) {
      return;
    }

    const polygonList: number[][][][] = [];
    if (geom.type === 'Polygon' && Array.isArray(geom.arcs)) {
      polygonList.push(geom.arcs as number[][][]);
    } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.arcs)) {
      for (const poly of geom.arcs as number[][][][]) {
        if (Array.isArray(poly)) polygonList.push(poly);
      }
    }

    const severity = severityFromState(props.state);
    const rawName = [props.area_name, props.parent_name].filter(Boolean).join(', ').trim();
    const name = rawName || 'Active flood area';
    const baseId = String(props.area_id ?? props.geom_id ?? `pb-${idx}`);
    let addedForGeom = false;

    polygonList.forEach((polyArcs, pIdx) => {
      const rings: [number, number][][] = [];
      for (const ringArcs of polyArcs) {
        if (!Array.isArray(ringArcs)) continue;
        const decoded = decodeRing(ringArcs as unknown as number[], arcs, transform);
        if (decoded.length >= 3) rings.push(decoded);
      }
      if (rings.length === 0) return;
      const stats = computeRingCentroidAndRadius(rings[0]);
      zones.push({
        id: polygonList.length > 1 ? `${baseId}-${pIdx}` : baseId,
        name,
        severity,
        lat: stats.lat,
        lng: stats.lng,
        radiusKm: stats.radiusKm,
        polygon: rings,
      });
      addedForGeom = true;
    });

    if (addedForGeom && severityRank(severity) > severityRank(maxSeverity)) {
      maxSeverity = severity;
    }
  });

  return {
    available: true,
    provider: 'PetaBencana.id',
    activeCount: zones.length,
    maxSeverity,
    zones,
    attribution: 'PetaBencana.id',
  };
}

function isValidLiveContext(value: unknown): value is LiveContext {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Partial<LiveContext>;
  return (
    (obj.source === 'backend' || obj.source === 'direct' || obj.source === 'offline') &&
    (obj.weather === null || typeof obj.weather === 'object') &&
    (obj.floods === null || typeof obj.floods === 'object')
  );
}

const DKI_BOUNDS = {
  minLng: 106.66,
  maxLng: 107.02,
  minLat: -6.42,
  maxLat: -6.05,
} as const;

function polygonOverlapsDki(ring: [number, number][]): boolean {
  for (const pt of ring) {
    if (
      pt[0] >= DKI_BOUNDS.minLng &&
      pt[0] <= DKI_BOUNDS.maxLng &&
      pt[1] >= DKI_BOUNDS.minLat &&
      pt[1] <= DKI_BOUNDS.maxLat
    ) {
      return true;
    }
  }
  return false;
}

/** Strictly filter alerts to Core DKI Jakarta (removes Bogor/Depok/Tangerang/Bekasi leaks). */
export function filterDkiAlerts(alerts: ReadonlyArray<WeatherAlert> | undefined): WeatherAlert[] {
  if (!Array.isArray(alerts) || alerts.length === 0) return [];
  const out: WeatherAlert[] = [];
  for (const alert of alerts) {
    const primary = alert.primaryKecamatan ? filterDkiKecamatanNames(alert.primaryKecamatan) : undefined;
    const spread = alert.spreadKecamatan ? filterDkiKecamatanNames(alert.spreadKecamatan) : undefined;
    const base = filterDkiKecamatanNames(alert.kecamatan);
    const kecamatan =
      base.length > 0
        ? base
        : primary && primary.length > 0
          ? primary
          : spread && spread.length > 0
            ? spread
            : [];
    const hasDkiPoly = Boolean(
      alert.polygons?.some(
        (ring: [number, number][]) =>
          Array.isArray(ring) && ring.length >= 3 && polygonOverlapsDki(ring),
      ),
    );
    if (kecamatan.length === 0 && !hasDkiPoly) continue;
    out.push({
      ...alert,
      kecamatan,
      primaryKecamatan: primary && primary.length > 0 ? primary : undefined,
      spreadKecamatan: spread && spread.length > 0 ? spread : undefined,
    });
  }
  return out;
}

/**
 * Fetch live Jakarta weather (BMKG), 5 kota regions, optional on-demand kecamatan weather,
 * DKI-filtered alerts, and 24h-filtered PetaBencana flood zones.
 * Strategy: backend `GET /api/context` first, then direct CORS fetches (for static GitHub Pages deploy),
 * finally honest `source: 'offline'` fallback. Never throws.
 */
export async function fetchLiveContext(opts?: {
  apiBase?: string;
  signal?: AbortSignal;
  force?: boolean;
  adm4?: string;
  origLat?: number;
  origLng?: number;
  destLat?: number;
  destLng?: number;
  kecamatanIds?: string[];
}): Promise<LiveContext> {
  const requestedIds: string[] = [];
  const pushValidId = (id: string) => {
    if (requestedIds.length >= 5) return;
    const entry = KECAMATAN_BY_ID.get(id);
    if (!entry || entry.isIsland || requestedIds.includes(id)) return;
    requestedIds.push(id);
  };
  if (Array.isArray(opts?.kecamatanIds)) {
    for (const id of opts.kecamatanIds) pushValidId(id);
  }
  if (
    opts?.origLat !== undefined &&
    opts?.origLng !== undefined &&
    opts?.destLat !== undefined &&
    opts?.destLng !== undefined
  ) {
    for (const id of collectRouteKecamatanIds(opts.origLat, opts.origLng, opts.destLat, opts.destLng)) {
      pushValidId(id);
    }
  } else if (opts?.origLat !== undefined && opts?.origLng !== undefined) {
    for (const id of collectRouteKecamatanIds(opts.origLat, opts.origLng, opts.origLat, opts.origLng, 1)) {
      pushValidId(id);
    }
  } else if (opts?.destLat !== undefined && opts?.destLng !== undefined) {
    for (const id of collectRouteKecamatanIds(opts.destLat, opts.destLng, opts.destLat, opts.destLng, 1)) {
      pushValidId(id);
    }
  }

  const cached = readStoredCache();
  if (!opts?.force && cached && isCacheFresh(cached)) {
    const missingAnyKec = requestedIds.some((id) => !cached.kecamatanWeather?.[id]);
    if (!missingAnyKec) {
      return cached;
    }
  }

  const apiBase = (opts?.apiBase ?? '/api').replace(/\/+$/, '');
  const errors: string[] = [];
  const params = new URLSearchParams();
  if (opts?.force) params.set('refresh', 'true');
  if (opts?.origLat !== undefined && Number.isFinite(opts.origLat)) {
    params.set('origLat', opts.origLat.toFixed(5));
  }
  if (opts?.origLng !== undefined && Number.isFinite(opts.origLng)) {
    params.set('origLng', opts.origLng.toFixed(5));
  }
  if (opts?.destLat !== undefined && Number.isFinite(opts.destLat)) {
    params.set('destLat', opts.destLat.toFixed(5));
  }
  if (opts?.destLng !== undefined && Number.isFinite(opts.destLng)) {
    params.set('destLng', opts.destLng.toFixed(5));
  }
  if (requestedIds.length > 0) {
    params.set('kecamatan', requestedIds.join(','));
  }
  const qs = params.toString();
  const contextUrl = qs ? `${apiBase}/context?${qs}` : `${apiBase}/context`;

  // 1. Try backend endpoint first
  try {
    const backendData = await fetchJsonWithTimeout(contextUrl, DEFAULT_TIMEOUT_MS, opts?.signal);
    if (isValidLiveContext(backendData)) {
      const mergedKec: Record<string, RegionWeather> = {
        ...(cached && isCacheFresh(cached) ? cached.kecamatanWeather : undefined),
        ...(backendData.kecamatanWeather ?? undefined),
      };
      const communityWeather =
        backendData.communityWeather &&
        typeof backendData.communityWeather === 'object' &&
        !Array.isArray(backendData.communityWeather) &&
        Object.keys(backendData.communityWeather).length > 0
          ? backendData.communityWeather
          : undefined;
      const normalized: LiveContext = {
        ...backendData,
        source: backendData.source === 'offline' ? 'offline' : 'backend',
        fetchedAt: backendData.fetchedAt ?? new Date().toISOString(),
        kecamatanWeather: Object.keys(mergedKec).length > 0 ? mergedKec : undefined,
        alerts: backendData.alerts !== undefined ? filterDkiAlerts(backendData.alerts) : undefined,
        communityWeather,
      };
      if (normalized.weather?.available || normalized.floods?.available) {
        writeCache(normalized);
        return normalized;
      }
      if (Array.isArray(normalized.errors)) {
        errors.push(...normalized.errors);
      }
    }
  } catch (err) {
    if (opts?.signal?.aborted) {
      return {
        source: 'offline',
        fetchedAt: new Date().toISOString(),
        weather: null,
        floods: null,
        errors: ['Request aborted'],
      };
    }
    errors.push(`backend: ${err instanceof Error ? err.message : 'unreachable'}`);
  }

  // 2. Direct browser fallback (verified ACAO: '*' on both BMKG and PetaBencana)
  const adm4 = encodeURIComponent(opts?.adm4 ?? DEFAULT_ADM4);
  const [bmkgRes, pbRes] = await Promise.allSettled([
    fetchJsonWithTimeout(`${BMKG_BASE_URL}?adm4=${adm4}`, DEFAULT_TIMEOUT_MS, opts?.signal).then(
      parseBmkgWeather,
    ),
    fetchJsonWithTimeout(PETABENCANA_FLOODS_URL, DEFAULT_TIMEOUT_MS, opts?.signal).then(
      parsePetaBencanaFloods,
    ),
  ]);

  let weather: LiveWeather | null = null;
  if (bmkgRes.status === 'fulfilled') {
    weather = bmkgRes.value;
  } else {
    errors.push(`BMKG: ${bmkgRes.reason instanceof Error ? bmkgRes.reason.message : 'failed'}`);
  }

  let floods: LiveFloods | null = null;
  if (pbRes.status === 'fulfilled') {
    floods = pbRes.value;
  } else {
    errors.push(
      `PetaBencana: ${pbRes.reason instanceof Error ? pbRes.reason.message : 'failed'}`,
    );
  }

  const anyAvailable = Boolean(weather?.available || floods?.available);
  const result: LiveContext = {
    source: anyAvailable ? 'direct' : 'offline',
    fetchedAt: new Date().toISOString(),
    weather,
    floods,
    errors: errors.length > 0 ? errors : undefined,
  };

  writeCache(result);
  return result;
}
