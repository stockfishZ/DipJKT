import type { Coord, DeepLink, TransitMode } from '../types';

export const EARTH_RADIUS_M = 6371000;

/** Core + Greater DKI Jakarta sanity bounds ([minLng, minLat, maxLng, maxLat]) */
export const JAKARTA_BOUNDS = {
  minLng: 106.66,
  maxLng: 107.02,
  minLat: -6.42,
  maxLat: -6.05,
} as const;

const TO_RAD = Math.PI / 180;

/** Great-circle distance in meters between two [lng, lat] coordinates. */
export function haversineMeters(a: Coord, b: Coord): number {
  const dLat = (b[1] - a[1]) * TO_RAD;
  const dLng = (b[0] - a[0]) * TO_RAD;
  const lat1 = a[1] * TO_RAD;
  const lat2 = b[1] * TO_RAD;

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat +
    Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Total distance in meters along a polyline. */
export function polylineLengthMeters(coords: Coord[]): number {
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += haversineMeters(coords[i - 1], coords[i]);
  }
  return total;
}

/** Linearly interpolate points between two coordinates. */
export function interpolateLine(a: Coord, b: Coord, steps = 4): Coord[] {
  const count = Math.max(1, steps);
  const out: Coord[] = [];
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return out;
}

/** Find the index of the vertex closest to a given coordinate. */
export function findNearestVertexIndex(coords: Coord[], target: Coord): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = haversineMeters(coords[i], target);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/** Project target onto closest segment of a polyline. */
export function closestPointOnPolyline(
  target: Coord,
  coords: Coord[],
): { segmentIndex: number; t: number; point: Coord; distanceMeters: number } {
  if (coords.length === 0) {
    return { segmentIndex: 0, t: 0, point: target, distanceMeters: Infinity };
  }
  if (coords.length === 1) {
    return {
      segmentIndex: 0,
      t: 0,
      point: coords[0],
      distanceMeters: haversineMeters(target, coords[0]),
    };
  }

  let bestSeg = 0;
  let bestT = 0;
  let bestPoint = coords[0];
  let bestDist = Infinity;

  const cosLat = Math.cos(target[1] * TO_RAD);

  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const abX = (b[0] - a[0]) * cosLat;
    const abY = b[1] - a[1];
    const apX = (target[0] - a[0]) * cosLat;
    const apY = target[1] - a[1];
    const abLenSq = abX * abX + abY * abY;
    const t = abLenSq > 0 ? Math.max(0, Math.min(1, (apX * abX + apY * abY) / abLenSq)) : 0;
    const proj: Coord = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const d = haversineMeters(target, proj);
    if (d < bestDist) {
      bestDist = d;
      bestSeg = i;
      bestT = t;
      bestPoint = proj;
    }
  }

  return {
    segmentIndex: bestSeg,
    t: bestT,
    point: bestPoint,
    distanceMeters: bestDist,
  };
}

/**
 * Slice a polyline between two coordinates.
 * - For linear paths, slices forward or backward cleanly depending on vertex order.
 * - For closed loops with `oneWay: true`, always slices strictly forward (wrapping around index 0).
 * - For bidirectional closed loops (`isLoop: true, oneWay: false`), picks the shorter arc.
 */
export function slicePolylineBetweenCoords(
  coords: Coord[],
  startCoord: Coord,
  endCoord: Coord,
  options?: { isLoop?: boolean; oneWay?: boolean },
): { geometry: Coord[]; distanceMeters: number } {
  if (coords.length < 2) {
    const g: Coord[] = [startCoord, endCoord];
    return { geometry: g, distanceMeters: haversineMeters(startCoord, endCoord) };
  }

  const isClosedLoop = Boolean(options?.isLoop);
  const oneWay = Boolean(options?.oneWay);

  // Exclude duplicated closing vertex when indexing circularly
  const isDuplicateTail =
    isClosedLoop &&
    coords.length > 2 &&
    haversineMeters(coords[0], coords[coords.length - 1]) < 15;
  const ring = isDuplicateTail ? coords.slice(0, -1) : coords;
  const n = ring.length;

  const sIdx = findNearestVertexIndex(ring, startCoord);
  const eIdx = findNearestVertexIndex(ring, endCoord);

  if (sIdx === eIdx) {
    const g: Coord[] = [startCoord, endCoord];
    return { geometry: g, distanceMeters: haversineMeters(startCoord, endCoord) };
  }

  const forwardPath = (): Coord[] => {
    const pts: Coord[] = [];
    let idx = sIdx;
    let guard = 0;
    while (guard <= n) {
      pts.push(ring[idx]);
      if (idx === eIdx) break;
      idx = (idx + 1) % n;
      guard++;
    }
    return pts;
  };

  const backwardPath = (): Coord[] => {
    const pts: Coord[] = [];
    let idx = sIdx;
    let guard = 0;
    while (guard <= n) {
      pts.push(ring[idx]);
      if (idx === eIdx) break;
      idx = (idx - 1 + n) % n;
      guard++;
    }
    return pts;
  };

  let geometry: Coord[];
  if (isClosedLoop) {
    if (oneWay) {
      geometry = forwardPath();
    } else {
      const fwd = forwardPath();
      const bwd = backwardPath();
      geometry = polylineLengthMeters(fwd) <= polylineLengthMeters(bwd) ? fwd : bwd;
    }
  } else if (sIdx < eIdx) {
    geometry = ring.slice(sIdx, eIdx + 1);
  } else {
    geometry = ring.slice(eIdx, sIdx + 1).reverse();
  }

  // Ensure endpoints match exact stop coordinates if slightly offset
  if (geometry.length >= 1) {
    geometry = [
      startCoord,
      ...geometry.slice(1, Math.max(1, geometry.length - 1)),
      endCoord,
    ];
  }

  return {
    geometry,
    distanceMeters: Math.round(polylineLengthMeters(geometry)),
  };
}

/** Round an IDR fare estimate to the nearest Rp500 for honest civic readability. */
export function roundTo500(value: number): number {
  return Math.max(0, Math.round(value / 500) * 500);
}

/** Format an IDR amount compactly (e.g. 14000 -> "Rp14k", 3500 -> "Rp3.5k", 0 -> "Rp0"). */
export function formatIdrShort(amount: number): string {
  if (amount <= 0) return 'Rp0';
  if (amount < 1000) return `Rp${amount}`;
  const thousands = amount / 1000;
  if (Number.isInteger(thousands)) return `Rp${thousands}k`;
  return `Rp${thousands.toFixed(1)}k`;
}

/** Format a walking distance cleanly (e.g. 420 -> "420m", 1250 -> "1.3 km"). */
export function formatDistanceShort(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)}m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

/** Estimate Jakarta walking duration range (minutes). */
export function estimateWalkMinutes(
  distanceMeters: number,
  options?: { heavyBags?: boolean; raining?: boolean; heavyRain?: boolean },
): [number, number] {
  if (distanceMeters <= 15) return [0, 1];
  const roadMeters = distanceMeters * 1.18;
  let fastMpm = 84; // ~5.0 km/h
  let slowMpm = 70; // ~4.2 km/h
  if (options?.heavyBags) {
    fastMpm *= 0.78;
    slowMpm *= 0.72;
  }
  if (options?.raining || options?.heavyRain) {
    fastMpm *= 0.88;
    slowMpm *= 0.82;
  }
  const minT = Math.max(1, Math.floor(roadMeters / fastMpm));
  const maxT = Math.max(minT + 1, Math.ceil(roadMeters / slowMpm));
  return [minT, maxT];
}

/** Estimate GoRide / GrabBike distance-based time & fare range. */
export function estimateOjolMoto(
  straightMeters: number,
  options?: { inHurry?: boolean; afterHours?: boolean },
): { distanceMeters: number; durationMin: [number, number]; fareIdr: [number, number] } {
  const roadMeters = Math.max(300, Math.round(straightMeters * 1.32));
  const km = roadMeters / 1000;

  // Base Jakarta GoRide/GrabBike tariff estimate (2025-2026 range)
  const extraKm = Math.max(0, km - 3.5);
  const lowFare = roundTo500(9500 + extraKm * 2100);
  const highFare = roundTo500(13500 + extraKm * 3100 + (options?.afterHours ? 3000 : 0));

  const pickupLow = options?.inHurry ? 2 : 3;
  const pickupHigh = options?.afterHours ? 8 : 6;
  const rideLow = Math.max(2, Math.round((km / 28) * 60));
  const rideHigh = Math.max(rideLow + 2, Math.round((km / 18) * 60));

  return {
    distanceMeters: roadMeters,
    durationMin: [pickupLow + rideLow, pickupHigh + rideHigh],
    fareIdr: [lowFare, Math.max(lowFare + 3000, highFare)],
  };
}

/** Estimate GoCar / GrabCar distance-based time & fare range. */
export function estimateOjolCar(
  straightMeters: number,
  options?: {
    raining?: boolean;
    lightRain?: boolean;
    heavyRain?: boolean;
    afterHours?: boolean;
  },
): { distanceMeters: number; durationMin: [number, number]; fareIdr: [number, number] } {
  const roadMeters = Math.max(400, Math.round(straightMeters * 1.36));
  const km = roadMeters / 1000;

  const isHeavy = Boolean(options?.heavyRain);
  const isLight = !isHeavy && (Boolean(options?.lightRain) || Boolean(options?.raining));

  const extraKm = Math.max(0, km - 3.5);
  const surgeMult = isHeavy ? 1.25 : isLight ? 1.12 : 1.0;
  const lowFare = roundTo500((16000 + extraKm * 4300) * surgeMult);
  const highFare = roundTo500(
    (22000 + extraKm * 6200 + (options?.afterHours ? 5000 : 0)) * surgeMult,
  );

  const pickupLow = isHeavy ? 6 : isLight ? 5 : 4;
  const pickupHigh = isHeavy ? 12 : isLight ? 10 : options?.afterHours ? 9 : 8;
  const rideLowSpd = isHeavy ? 18 : isLight ? 21 : 24;
  const rideHighSpd = isHeavy ? 11 : isLight ? 12.5 : 14;
  const rideLow = Math.max(3, Math.round((km / rideLowSpd) * 60));
  const rideHigh = Math.max(rideLow + 3, Math.round((km / rideHighSpd) * 60));

  return {
    distanceMeters: roadMeters,
    durationMin: [pickupLow + rideLow, pickupHigh + rideHigh],
    fareIdr: [lowFare, Math.max(lowFare + 5000, highFare)],
  };
}

/** Build Gojek & Grab deep links with pickup and destination pre-filled. */
export function buildOjolDeepLinks(
  pickupCoord: Coord,
  pickupLabel: string,
  destCoord: Coord,
  targetLabel: string,
  kind: 'moto' | 'car',
): DeepLink {
  const [pLng, pLat] = pickupCoord;
  const [dLng, dLat] = destCoord;
  const encodedPickup = encodeURIComponent(pickupLabel);
  const encodedDest = encodeURIComponent(targetLabel);
  const gojekService = kind === 'moto' ? 'goride' : 'gocar';
  const grabTaxiType = kind === 'moto' ? 'bike' : 'justgrab';

  const gojek = `gojek://${gojekService}?pickup_lat=${pLat.toFixed(6)}&pickup_lng=${pLng.toFixed(6)}&pickup_name=${encodedPickup}&destination_lat=${dLat.toFixed(6)}&destination_lng=${dLng.toFixed(6)}&destination_name=${encodedDest}`;
  const grab = `grab://open?screenType=BOOKING&pickUpLatitude=${pLat.toFixed(6)}&pickUpLongitude=${pLng.toFixed(6)}&pickUpName=${encodedPickup}&dropOffLatitude=${dLat.toFixed(6)}&dropOffLongitude=${dLng.toFixed(6)}&dropOffName=${encodedDest}&service=${grabTaxiType}`;

  return { gojek, grab, targetLabel };
}

/** Rough check whether a coordinate lies within Greater DKI Jakarta bounds. */
export function isCoordInJakartaBounds(coord: Coord): boolean {
  const [lng, lat] = coord;
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return false;
  return (
    lng >= JAKARTA_BOUNDS.minLng &&
    lng <= JAKARTA_BOUNDS.maxLng &&
    lat >= JAKARTA_BOUNDS.minLat &&
    lat <= JAKARTA_BOUNDS.maxLat
  );
}

/** Canonical transit mode display colors. */
export const MODE_COLORS: Record<TransitMode, string> = {
  walk: '#525C68',
  mrt: '#1D2530',
  lrt: '#7C3AED',
  krl: '#D13438',
  tj: '#0B63B6',
  mikrotrans: '#D97706',
  ojol_moto: '#15803D',
  ojol_car: '#0F766E',
};
