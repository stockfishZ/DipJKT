import type { Coord, RouteOption, TransitMode } from '../types';

export type RoadProfile = 'walk' | 'ojol_moto' | 'ojol_car';

export interface RoadSnapResult {
  coords: Coord[];
  snapped: boolean;
  source: 'cache' | 'live' | 'fallback';
  profile: RoadProfile;
  distanceMeters?: number;
  startConnector?: [Coord, Coord];
  endConnector?: [Coord, Coord];
}

interface CachedRoadEntry {
  coords: Coord[];
  distanceMeters?: number;
  savedAt: number;
}

interface StoredCachePayload {
  version: 1;
  entries: Record<string, CachedRoadEntry>;
}

export const ROAD_CACHE_STORAGE_KEY = 'dipjkt_road_cache_v2';
const LEGACY_CACHE_STORAGE_KEY = 'dipjkt_road_cache_v1';

const MEMORY_CACHE_MAX = 160;
const STORAGE_CACHE_MAX = 48;
const DEFAULT_TIMEOUT_MS = 4500;
const MIN_SNAP_DISTANCE_METERS = 25;
const CONNECTOR_MIN_METERS = 20;
const CONNECTOR_MAX_METERS = 2500;
const SIMPLIFY_TRIGGER_POINTS = 1200;
const SIMPLIFY_TOLERANCE_METERS = 0.8;
const EARTH_RADIUS_M = 6_371_000;

type ValhallaCosting = 'pedestrian' | 'motor_scooter' | 'auto';

/**
 * Verified CORS-enabled OSM routing endpoints (Access-Control-Allow-Origin: *).
 * 1. Primary: Valhalla (zero-preflight GET) with authentic Jakarta profiles:
 *    - `pedestrian` for walk
 *    - `motor_scooter` for ojol_moto (real motorcycle routing, avoids tollways)
 *    - `auto` for ojol_car
 * 2. Fallbacks: routing.openstreetmap.de (distinct foot/bike/car) and project-osrm.org.
 */
const VALHALLA_ROUTE_URL = 'https://valhalla1.openstreetmap.de/route';

const VALHALLA_COSTINGS: Record<RoadProfile, ValhallaCosting> = {
  walk: 'pedestrian',
  ojol_moto: 'motor_scooter',
  ojol_car: 'auto',
};

const OSRM_FALLBACK_ENDPOINTS: Record<RoadProfile, readonly string[]> = {
  walk: [
    'https://routing.openstreetmap.de/routed-foot/route/v1/driving',
    'https://routing.openstreetmap.de/routed-bike/route/v1/driving',
    'https://router.project-osrm.org/route/v1/driving',
  ],
  ojol_moto: [
    'https://routing.openstreetmap.de/routed-bike/route/v1/driving',
    'https://routing.openstreetmap.de/routed-car/route/v1/driving',
    'https://router.project-osrm.org/route/v1/driving',
  ],
  ojol_car: [
    'https://routing.openstreetmap.de/routed-car/route/v1/driving',
    'https://router.project-osrm.org/route/v1/driving',
  ],
};

const memoryCache = new Map<string, CachedRoadEntry>();
const inFlightRequests = new Map<string, Promise<RoadSnapResult>>();
let storageHydrated = false;

export function isRoadRoutableMode(mode: TransitMode): mode is RoadProfile {
  return mode === 'walk' || mode === 'ojol_moto' || mode === 'ojol_car';
}

function isFiniteCoord(c: unknown): c is Coord {
  return (
    Array.isArray(c) &&
    c.length === 2 &&
    typeof c[0] === 'number' &&
    typeof c[1] === 'number' &&
    Number.isFinite(c[0]) &&
    Number.isFinite(c[1]) &&
    c[0] >= -180 &&
    c[0] <= 180 &&
    c[1] >= -90 &&
    c[1] <= 90
  );
}

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function haversineMeters(a: Coord, b: Coord): number {
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function roundCoord6(c: Coord): Coord {
  // Preserve full Valhalla polyline6 precision (~0.11m) for razor-sharp bends & roundabouts
  return [Number(c[0].toFixed(6)), Number(c[1].toFixed(6))];
}

function makeCacheKey(profile: RoadProfile, from: Coord, to: Coord): string {
  // ~11m key precision so nearby repeated queries reuse cached road paths
  return `${profile}:${from[0].toFixed(4)},${from[1].toFixed(4)};${to[0].toFixed(4)},${to[1].toFixed(4)}`;
}

function perpendicularDistanceMeters(p: Coord, a: Coord, b: Coord): number {
  const cosLat = Math.cos(toRad(-6.21));
  const px = (p[0] - a[0]) * cosLat * 111_320;
  const py = (p[1] - a[1]) * 110_540;
  const bx = (b[0] - a[0]) * cosLat * 111_320;
  const by = (b[1] - a[1]) * 110_540;
  const lenSq = bx * bx + by * by;
  if (lenSq < 1e-6) return Math.hypot(px, py);
  const t = Math.max(0, Math.min(1, (px * bx + py * by) / lenSq));
  return Math.hypot(px - t * bx, py - t * by);
}

/** Iterative Ramer-Douglas-Peucker simplification (0.8m ultra-fine) for extreme polylines */
function simplifyCoords(coords: Coord[], toleranceMeters: number): Coord[] {
  if (coords.length <= SIMPLIFY_TRIGGER_POINTS) {
    return coords.map(roundCoord6);
  }
  const keep = new Uint8Array(coords.length);
  keep[0] = 1;
  keep[coords.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, coords.length - 1]];

  while (stack.length > 0) {
    const pair = stack.pop();
    if (!pair) break;
    const [start, end] = pair;
    if (end - start <= 1) continue;

    let maxDist = -1;
    let maxIdx = -1;
    const a = coords[start];
    const b = coords[end];

    for (let i = start + 1; i < end; i++) {
      const d = perpendicularDistanceMeters(coords[i], a, b);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }

    if (maxDist > toleranceMeters && maxIdx > start) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: Coord[] = [];
  for (let i = 0; i < coords.length; i++) {
    if (keep[i]) out.push(roundCoord6(coords[i]));
  }
  return out;
}

function hydrateCacheFromStorage(): void {
  if (storageHydrated) return;
  storageHydrated = true;
  if (typeof window === 'undefined') return;
  try {
    // Drop stale coarse v1 cache so old 5.5m-simplified curves are never reused
    window.localStorage.removeItem(LEGACY_CACHE_STORAGE_KEY);
    const raw = window.localStorage.getItem(ROAD_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<StoredCachePayload>;
    if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return;
    const pairs = Object.entries(parsed.entries)
      .filter(([, entry]) => entry && Array.isArray(entry.coords) && entry.coords.length >= 2)
      .sort((a, b) => (a[1].savedAt ?? 0) - (b[1].savedAt ?? 0))
      .slice(-STORAGE_CACHE_MAX);

    for (const [key, entry] of pairs) {
      const validCoords = entry.coords.filter(isFiniteCoord);
      if (validCoords.length >= 2) {
        memoryCache.set(key, {
          coords: validCoords,
          distanceMeters:
            typeof entry.distanceMeters === 'number' && Number.isFinite(entry.distanceMeters)
              ? entry.distanceMeters
              : undefined,
          savedAt: typeof entry.savedAt === 'number' ? entry.savedAt : Date.now(),
        });
      }
    }
  } catch {
    // Ignore storage read errors in restricted/private browsing contexts
  }
}

function persistEntryToStorage(key: string, entry: CachedRoadEntry): void {
  // Keep memory cache bounded (insertion-order FIFO eviction)
  if (memoryCache.has(key)) memoryCache.delete(key);
  memoryCache.set(key, entry);
  while (memoryCache.size > MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }

  if (typeof window === 'undefined') return;
  try {
    const existingRaw = window.localStorage.getItem(ROAD_CACHE_STORAGE_KEY);
    const entries: Record<string, CachedRoadEntry> = {};
    if (existingRaw) {
      const parsed = JSON.parse(existingRaw) as Partial<StoredCachePayload>;
      if (parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        Object.assign(entries, parsed.entries);
      }
    }
    entries[key] = entry;

    const keysByAge = Object.keys(entries).sort(
      (a, b) => (entries[a]?.savedAt ?? 0) - (entries[b]?.savedAt ?? 0),
    );
    while (keysByAge.length > STORAGE_CACHE_MAX) {
      const dropKey = keysByAge.shift();
      if (dropKey) delete entries[dropKey];
    }

    const payload: StoredCachePayload = { version: 1, entries };
    try {
      window.localStorage.setItem(ROAD_CACHE_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // On quota pressure with high-precision curves, retain newest 16 entries
      const trimmed: Record<string, CachedRoadEntry> = {};
      for (const k of keysByAge.slice(-16)) {
        trimmed[k] = entries[k];
      }
      window.localStorage.setItem(
        ROAD_CACHE_STORAGE_KEY,
        JSON.stringify({ version: 1, entries: trimmed } satisfies StoredCachePayload),
      );
    }
  } catch {
    // Disabled storage or still over quota — keep in-memory cache working silently
  }
}

function attachConnectors(
  from: Coord,
  to: Coord,
  snappedCoords: Coord[],
): { startConnector?: [Coord, Coord]; endConnector?: [Coord, Coord] } {
  if (snappedCoords.length < 2) return {};
  const startGap = haversineMeters(from, snappedCoords[0]);
  const endGap = haversineMeters(snappedCoords[snappedCoords.length - 1], to);

  const result: { startConnector?: [Coord, Coord]; endConnector?: [Coord, Coord] } = {};
  if (startGap > CONNECTOR_MIN_METERS && startGap <= CONNECTOR_MAX_METERS) {
    result.startConnector = [roundCoord6(from), snappedCoords[0]];
  }
  if (endGap > CONNECTOR_MIN_METERS && endGap <= CONNECTOR_MAX_METERS) {
    result.endConnector = [snappedCoords[snappedCoords.length - 1], roundCoord6(to)];
  }
  return result;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      },
    );
  });
}

/** Decodes Valhalla precision-6 encoded polyline into GeoJSON [lng, lat] coords */
function decodePolyline6(encoded: string): Coord[] {
  const coords: Coord[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    const c: Coord = [lng * 1e-6, lat * 1e-6];
    if (isFiniteCoord(c)) coords.push(c);
  }

  return coords;
}

function validateAndSimplifyRoute(
  from: Coord,
  to: Coord,
  validCoords: Coord[],
  distanceMeters?: number,
): { coords: Coord[]; distanceMeters?: number } | null {
  if (validCoords.length < 2) return null;

  // Reject obviously bogus snaps (e.g., snapped across Jakarta Bay)
  if (
    haversineMeters(from, validCoords[0]) > CONNECTOR_MAX_METERS ||
    haversineMeters(to, validCoords[validCoords.length - 1]) > CONNECTOR_MAX_METERS
  ) {
    return null;
  }

  const simplified = simplifyCoords(validCoords, SIMPLIFY_TOLERANCE_METERS);
  if (simplified.length < 2) return null;

  return {
    coords: simplified,
    distanceMeters:
      typeof distanceMeters === 'number' && Number.isFinite(distanceMeters)
        ? Math.round(distanceMeters)
        : undefined,
  };
}

async function fetchFromValhalla(
  profile: RoadProfile,
  from: Coord,
  to: Coord,
  timeoutMs: number,
): Promise<{ coords: Coord[]; distanceMeters?: number } | null> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const payload = JSON.stringify({
      locations: [
        { lat: Number(from[1].toFixed(6)), lon: Number(from[0].toFixed(6)) },
        { lat: Number(to[1].toFixed(6)), lon: Number(to[0].toFixed(6)) },
      ],
      costing: VALHALLA_COSTINGS[profile],
      directions_options: { units: 'km' },
    });
    const url = `${VALHALLA_ROUTE_URL}?json=${encodeURIComponent(payload)}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      trip?: {
        summary?: { length?: number };
        legs?: Array<{ shape?: string }>;
      };
    };
    const shape = data.trip?.legs?.[0]?.shape;
    if (typeof shape !== 'string' || shape.length === 0) return null;

    const decoded = decodePolyline6(shape);
    const lengthKm = data.trip?.summary?.length;
    const distanceMeters = typeof lengthKm === 'number' ? lengthKm * 1000 : undefined;
    return validateAndSimplifyRoute(from, to, decoded, distanceMeters);
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

async function fetchFromEndpoints(
  profile: RoadProfile,
  from: Coord,
  to: Coord,
  timeoutMs: number,
): Promise<{ coords: Coord[]; distanceMeters?: number } | null> {
  // Primary: Valhalla with motor_scooter / auto / pedestrian profiles (zero-preflight GET)
  const valhallaRes = await fetchFromValhalla(profile, from, to, timeoutMs);
  if (valhallaRes) return valhallaRes;

  // Fallbacks: OSRM-compatible servers
  const endpoints = OSRM_FALLBACK_ENDPOINTS[profile];
  const coordPath = `${from[0].toFixed(6)},${from[1].toFixed(6)};${to[0].toFixed(6)},${to[1].toFixed(6)}`;

  for (const base of endpoints) {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${base}/${coordPath}?overview=full&geometries=geojson`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) continue;

      const data = (await res.json()) as {
        code?: string;
        routes?: Array<{
          distance?: number;
          geometry?: { type?: string; coordinates?: unknown };
        }>;
      };
      if (data.code !== 'Ok' || !Array.isArray(data.routes) || data.routes.length === 0) {
        continue;
      }

      const best = data.routes[0];
      const rawCoords = best?.geometry?.coordinates;
      if (!Array.isArray(rawCoords) || rawCoords.length < 2) continue;

      const validCoords = rawCoords.filter(isFiniteCoord);
      const validated = validateAndSimplifyRoute(from, to, validCoords, best.distance);
      if (validated) return validated;
    } catch {
      // Try next fallback endpoint
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  return null;
}

export async function snapLegToRoads(
  profile: RoadProfile,
  from: Coord,
  to: Coord,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    fallbackCoords?: Coord[];
  },
): Promise<RoadSnapResult> {
  const fallbackCoords: Coord[] =
    options?.fallbackCoords && options.fallbackCoords.length >= 2
      ? options.fallbackCoords
      : [from, to];

  const makeFallback = (): RoadSnapResult => ({
    coords: fallbackCoords,
    snapped: false,
    source: 'fallback',
    profile,
  });

  if (!isFiniteCoord(from) || !isFiniteCoord(to)) {
    return makeFallback();
  }

  if (haversineMeters(from, to) < MIN_SNAP_DISTANCE_METERS) {
    return makeFallback();
  }

  hydrateCacheFromStorage();
  const key = makeCacheKey(profile, from, to);

  const cached = memoryCache.get(key);
  if (cached) {
    return {
      coords: cached.coords,
      snapped: true,
      source: 'cache',
      profile,
      distanceMeters: cached.distanceMeters,
      ...attachConnectors(from, to, cached.coords),
    };
  }

  if (options?.signal?.aborted) {
    return makeFallback();
  }

  let shared = inFlightRequests.get(key);
  if (!shared) {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    shared = fetchFromEndpoints(profile, from, to, timeoutMs)
      .then((fetched): RoadSnapResult => {
        if (!fetched) {
          return makeFallback();
        }
        persistEntryToStorage(key, {
          coords: fetched.coords,
          distanceMeters: fetched.distanceMeters,
          savedAt: Date.now(),
        });
        return {
          coords: fetched.coords,
          snapped: true,
          source: 'live',
          profile,
          distanceMeters: fetched.distanceMeters,
          ...attachConnectors(from, to, fetched.coords),
        };
      })
      .finally(() => {
        inFlightRequests.delete(key);
      });

    inFlightRequests.set(key, shared);
  }

  const raced = await raceAbort(shared, options?.signal);
  return raced ?? makeFallback();
}

export async function snapRouteLegsToRoads(
  route: RouteOption,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<Record<string, RoadSnapResult>> {
  const results: Record<string, RoadSnapResult> = {};
  const tasks: Array<Promise<void>> = [];

  route.legs.forEach((leg, idx) => {
    if (!isRoadRoutableMode(leg.mode)) return;
    const coords = leg.geometry.filter(isFiniteCoord);
    if (coords.length < 2) return;

    const legKey = leg.id || `leg-${idx}`;
    const from = coords[0];
    const to = coords[coords.length - 1];

    tasks.push(
      snapLegToRoads(leg.mode, from, to, {
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
        fallbackCoords: coords,
      }).then((res) => {
        results[legKey] = res;
      }),
    );
  });

  await Promise.all(tasks);
  return results;
}
