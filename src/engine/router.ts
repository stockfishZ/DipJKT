import { CROWDED_HUB_IDS, LINE_BY_ID, STOP_BY_ID, STOPS, TRANSIT_LINES } from '../data/transitNetwork';
import type {
  ConditionId,
  Coord,
  DipmlLegInfo,
  LocalizedText,
  Preferences,
  RouteChangeDiff,
  RouteLeg,
  RouteOption,
  RouteRequest,
  RouteResponse,
  RouteTag,
  RouteTier,
  RuleViolation,
  Stop,
  TransitLine,
  TransitMode,
  WeatherSource,
} from '../types';
import {
  CFD_ADDED_MINUTES_TJ,
  buildDipmlContext,
  evaluateLegDipml,
  getLineTrafficMultiplier,
  getSegmentRainState,
  isLineCfdActive,
  lineMaxFloodPenalty,
  summarizeRouteDipml,
  type DipmlContext,
} from './dipml';
import {
  MODE_COLORS,
  buildOjolDeepLinks,
  estimateOjolCar,
  estimateOjolMoto,
  estimateWalkMinutes,
  formatIdrShort,
  haversineMeters,
  roundTo500,
  slicePolylineBetweenCoords,
} from './geo';

/** Sensible default saved preferences so first-time riders can route immediately. */
export const DEFAULT_PREFERENCES: Preferences = {
  maxWalkMeters: 1000,
  allowOjolMoto: true,
  allowOjolCar: true,
  maxBudgetIdr: 50000,
  maxTransfers: 2,
};

const INTERCHANGE_TRANSFER_RADIUS_M = 520;
const MAX_WALK_ACCESS_M = 2200;
const OJOL_BRIDGE_THRESHOLD_M = 260;
const OJOL_HUB_RADIUS_M = 6800;
const MAX_RETURNED_ROUTES = 8;

/** Average cruise speed (km/h) per transit mode inside core Jakarta. */
const MODE_SPEED_KMH: Record<TransitMode, number> = {
  walk: 4.5,
  mrt: 36,
  lrt: 32,
  krl: 32,
  tj: 22,
  mikrotrans: 16,
  ojol_moto: 23,
  ojol_car: 17,
};

interface TransitEdge {
  fromId: string;
  toId: string;
  lineId: string;
  distanceMeters: number;
  kind: 'ride';
}

interface TransferEdge {
  fromId: string;
  toId: string;
  distanceMeters: number;
  kind: 'transfer';
}

type GraphEdge = TransitEdge | TransferEdge;

// Precompute static stop adjacency graph once at module load (mirrors Rust in-memory graph).
const ADJACENCY = new Map<string, GraphEdge[]>();

function pushEdge(fromId: string, edge: GraphEdge): void {
  const list = ADJACENCY.get(fromId);
  if (list) list.push(edge);
  else ADJACENCY.set(fromId, [edge]);
}

const GRID_CELL_DEG = 0.005; // ~555m at Jakarta latitude (-6.2), covers 520m radius in 3x3 cells
const STOP_GRID = new Map<string, Stop[]>();
const OJOL_HUB_STOPS: Stop[] = STOPS.filter(
  (stop) =>
    stop.mode === 'mrt' ||
    stop.mode === 'lrt' ||
    stop.mode === 'krl' ||
    stop.isInterchange ||
    (stop.mode === 'tj' &&
      stop.lineIds.some((lid) => {
        const tier = LINE_BY_ID.get(lid)?.tier;
        return tier === 'brt' || tier === 'cross';
      })),
);

function gridKey(cx: number, cy: number): string {
  return `${cx}|${cy}`;
}

function populateStopGrid(): void {
  for (const stop of STOPS) {
    const cx = Math.floor(stop.coord[0] / GRID_CELL_DEG);
    const cy = Math.floor(stop.coord[1] / GRID_CELL_DEG);
    const k = gridKey(cx, cy);
    const bucket = STOP_GRID.get(k);
    if (bucket) bucket.push(stop);
    else STOP_GRID.set(k, [stop]);
  }
}

function queryGridRadius(coord: Coord, radiusCells: number): Stop[] {
  const cx = Math.floor(coord[0] / GRID_CELL_DEG);
  const cy = Math.floor(coord[1] / GRID_CELL_DEG);
  const out: Stop[] = [];
  for (let dx = -radiusCells; dx <= radiusCells; dx++) {
    for (let dy = -radiusCells; dy <= radiusCells; dy++) {
      const bucket = STOP_GRID.get(gridKey(cx + dx, cy + dy));
      if (bucket) {
        for (const s of bucket) out.push(s);
      }
    }
  }
  return out;
}

function buildStaticGraph(): void {
  populateStopGrid();

  // 1. Stop-to-stop transit edges along every line
  for (const line of TRANSIT_LINES) {
    const ids = line.stopIds;
    const count = ids.length;
    if (count < 2) continue;

    const addPair = (aId: string, bId: string) => {
      const a = STOP_BY_ID.get(aId);
      const b = STOP_BY_ID.get(bId);
      if (!a || !b) return;
      const dist = Math.max(120, Math.round(haversineMeters(a.coord, b.coord) * 1.12));
      pushEdge(aId, { fromId: aId, toId: bId, lineId: line.id, distanceMeters: dist, kind: 'ride' });
    };

    for (let i = 0; i < count - 1; i++) {
      addPair(ids[i], ids[i + 1]);
      if (!line.oneWay) {
        addPair(ids[i + 1], ids[i]);
      }
    }

    if (line.isLoop) {
      addPair(ids[count - 1], ids[0]);
      if (!line.oneWay) {
        addPair(ids[0], ids[count - 1]);
      }
    }
  }

  // 2. Pedestrian transfer links across nearby stops on different lines via spatial grid
  for (let i = 0; i < STOPS.length; i++) {
    const a = STOPS[i];
    const neighbors = queryGridRadius(a.coord, 1);
    const bestPerLine = new Map<string, { stop: Stop; dist: number }>();

    for (let j = 0; j < neighbors.length; j++) {
      const b = neighbors[j];
      if (b.id === a.id) continue;
      const sharesLine = a.lineIds.some((lid) => b.lineIds.includes(lid));
      if (sharesLine) continue;

      const dist = haversineMeters(a.coord, b.coord);
      if (dist > INTERCHANGE_TRANSFER_RADIUS_M) continue;

      for (const lid of b.lineIds) {
        const cur = bestPerLine.get(lid);
        if (!cur || dist < cur.dist) {
          bestPerLine.set(lid, { stop: b, dist });
        }
      }
    }

    const usedTargets = new Set<string>();
    for (const { stop: target, dist } of bestPerLine.values()) {
      if (usedTargets.has(target.id)) continue;
      usedTargets.add(target.id);
      pushEdge(a.id, {
        fromId: a.id,
        toId: target.id,
        distanceMeters: Math.round(dist),
        kind: 'transfer',
      });
    }
  }
}

buildStaticGraph();

/** Operating-hours check for a single transit line at integer/float WIB hour. */
export function isLineOpenAtHour(line: TransitLine, hour: number): boolean {
  const { open, close, is24h } = line.operatingHours;
  if (is24h) return true;
  if (close === 24) return hour >= open && hour < 24;
  if (open <= close) return hour >= open && hour < close;
  return hour >= open || hour < close;
}

function isAfterHoursJakarta(hour: number): boolean {
  return hour >= 23 || hour < 5;
}

function formatHourWib(hour: number): string {
  const totalMinutes = Math.round((((hour % 24) + 24) % 24) * 60) % (24 * 60);
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

const CROWDED_HUB_NAMES: ReadonlySet<string> = new Set(
  Array.from(CROWDED_HUB_IDS)
    .map((id) => STOP_BY_ID.get(id)?.name)
    .filter((name): name is string => Boolean(name)),
);

function estimateTransitLegFare(line: TransitLine, distanceMeters: number): [number, number] {
  if (line.mode === 'mikrotrans') return [0, 0];
  const km = Math.max(1, distanceMeters / 1000);
  if (line.farePerKmIdr) {
    const raw = line.baseFareIdr + Math.max(0, km - 2) * line.farePerKmIdr;
    const capped = line.mode === 'mrt' ? Math.min(14000, raw) : Math.min(20000, raw);
    const fare = roundTo500(capped);
    return [fare, fare];
  }
  return [line.baseFareIdr, line.baseFareIdr];
}

function getLineWaitRange(line: TransitLine, afterHours: boolean): [number, number] {
  if (afterHours && line.operatingHours.is24h) {
    return [18, 32];
  }
  return line.headwayMin;
}

function estimateRideMinutes(
  mode: TransitMode,
  distanceMeters: number,
  closedWarning: boolean,
): [number, number] {
  const speed = MODE_SPEED_KMH[mode];
  const km = Math.max(0.25, distanceMeters / 1000);
  const low = Math.max(1, Math.floor((km / (speed * 1.12)) * 60));
  const variance = mode === 'mikrotrans' ? 1.35 : mode === 'tj' ? 1.24 : 1.14;
  const high = Math.max(low + 1, Math.ceil((km / (speed / variance)) * 60));
  if (closedWarning) return [low, high + 6];
  return [low, high];
}

type AccessKind = 'walk' | 'ojol_moto' | 'ojol_car';

interface AccessOption {
  stop: Stop;
  kind: AccessKind;
  distanceMeters: number;
  durationMin: [number, number];
  fareIdr: [number, number];
  dipml?: DipmlLegInfo;
}

function buildOjolEstimateWithDipml(
  kind: 'ojol_moto' | 'ojol_car',
  straightMeters: number,
  fromCoord: Coord,
  toCoord: Coord,
  conditions: Set<ConditionId>,
  afterHours: boolean,
  dipmlCtx: DipmlContext,
): {
  distanceMeters: number;
  durationMin: [number, number];
  fareIdr: [number, number];
  dipml: DipmlLegInfo;
} {
  const manualRaining = conditions.has('raining');
  const inHurry = conditions.has('inHurry');
  const segRain = getSegmentRainState(fromCoord, toCoord, dipmlCtx);
  const carRaining = Boolean(manualRaining || segRain.raining);
  const carHeavy = Boolean(manualRaining || segRain.heavyRain);
  const carLight = carRaining && !carHeavy;

  let distanceMeters: number;
  let fareIdr: [number, number];
  let pickupLow: number;
  let pickupHigh: number;
  let rideLow: number;
  let rideHigh: number;

  if (kind === 'ojol_moto') {
    const est = estimateOjolMoto(straightMeters, { inHurry, afterHours });
    distanceMeters = est.distanceMeters;
    fareIdr = est.fareIdr;
    pickupLow = inHurry ? 2 : 3;
    pickupHigh = afterHours ? 8 : 6;
    rideLow = Math.max(1, est.durationMin[0] - pickupLow);
    rideHigh = Math.max(rideLow + 1, est.durationMin[1] - pickupHigh);
  } else {
    // Use dry ride speed as DipML base to avoid double-counting rain slowdown while keeping rain fare surge + pickup wait.
    const estFare = estimateOjolCar(straightMeters, {
      raining: carRaining,
      lightRain: carLight,
      heavyRain: carHeavy,
      afterHours,
    });
    const estDry = carRaining
      ? estimateOjolCar(straightMeters, { raining: false, afterHours })
      : estFare;
    distanceMeters = estFare.distanceMeters;
    fareIdr = estFare.fareIdr;
    const dryPickupLow = 4;
    const dryPickupHigh = afterHours ? 9 : 8;
    pickupLow = carHeavy ? 6 : carLight ? 5 : dryPickupLow;
    pickupHigh = carHeavy ? 12 : carLight ? 10 : dryPickupHigh;
    rideLow = Math.max(1, estDry.durationMin[0] - dryPickupLow);
    rideHigh = Math.max(rideLow + 1, estDry.durationMin[1] - dryPickupHigh);
  }

  const stubLeg: RouteLeg = {
    id: 'dipml-stub',
    mode: kind,
    color: MODE_COLORS[kind],
    fromName: '',
    toName: '',
    distanceMeters,
    durationMin: [rideLow + pickupLow, rideHigh + pickupHigh],
    fareIdr,
    geometry: [fromCoord, toCoord],
  };

  const adjusted = evaluateLegDipml(
    stubLeg,
    undefined,
    dipmlCtx,
    rideLow,
    rideHigh,
    pickupLow,
    pickupHigh,
  );

  return {
    distanceMeters,
    durationMin: adjusted.durationMin,
    fareIdr,
    dipml: adjusted.dipml,
  };
}

function dedupeByLineCoverage<T extends { stop: Stop; dist: number }>(
  sorted: T[],
  limit: number,
): T[] {
  const picked: T[] = [];
  const coveredLines = new Set<string>();
  for (const entry of sorted) {
    const hasNewLine = entry.stop.lineIds.some((lid) => !coveredLines.has(lid));
    if (!hasNewLine) continue;
    picked.push(entry);
    for (const lid of entry.stop.lineIds) coveredLines.add(lid);
    if (picked.length >= limit) break;
  }
  return picked;
}

function buildAccessOptions(
  coord: Coord,
  kind: AccessKind,
  conditions: Set<ConditionId>,
  afterHours: boolean,
  dipmlCtx: DipmlContext,
  isDestination: boolean,
): AccessOption[] {
  const raining = conditions.has('raining');
  const heavyBags = conditions.has('heavyBags');

  if (kind === 'walk') {
    const localStops = queryGridRadius(coord, 4); // ~2.2km window
    const source = localStops.length > 0 ? localStops : STOPS;
    const sorted = source
      .map((stop) => ({ stop, dist: haversineMeters(coord, stop.coord) }))
      .sort((a, b) => a.dist - b.dist || a.stop.id.localeCompare(b.stop.id));
    const inRadius = sorted.filter((s) => s.dist <= MAX_WALK_ACCESS_M);
    const picked =
      inRadius.length > 0
        ? dedupeByLineCoverage(inRadius, 8)
        : sorted.slice(0, 3);
    return picked.map(({ stop, dist }) => {
      const dm = Math.round(dist);
      const fromCoord = isDestination ? stop.coord : coord;
      const toCoord = isDestination ? coord : stop.coord;
      const segRain = getSegmentRainState(fromCoord, toCoord, dipmlCtx);
      return {
        stop,
        kind: 'walk',
        distanceMeters: dm,
        durationMin: estimateWalkMinutes(dm, {
          heavyBags,
          raining: raining || segRain.raining,
          heavyRain: raining || segRain.heavyRain,
        }),
        fareIdr: [0, 0],
      };
    });
  }

  // Ojol bridge prefers major rail/BRT/interchange hubs when distance >= 260m
  const eligible = OJOL_HUB_STOPS
    .map((stop) => ({ stop, dist: haversineMeters(coord, stop.coord) }))
    .filter(({ dist }) => dist >= OJOL_BRIDGE_THRESHOLD_M && dist <= OJOL_HUB_RADIUS_M)
    .sort((a, b) => {
      const bonusA = a.stop.mode === 'mrt' || a.stop.mode === 'krl' || a.stop.mode === 'lrt' ? 600 : a.stop.isInterchange ? 350 : 0;
      const bonusB = b.stop.mode === 'mrt' || b.stop.mode === 'krl' || b.stop.mode === 'lrt' ? 600 : b.stop.isInterchange ? 350 : 0;
      return a.dist - bonusA - (b.dist - bonusB) || a.stop.id.localeCompare(b.stop.id);
    });

  const picked = dedupeByLineCoverage(eligible, 6);
  return picked.map(({ stop, dist }) => {
    const fromCoord = isDestination ? stop.coord : coord;
    const toCoord = isDestination ? coord : stop.coord;
    const est = buildOjolEstimateWithDipml(
      kind,
      dist,
      fromCoord,
      toCoord,
      conditions,
      afterHours,
      dipmlCtx,
    );
    return {
      stop,
      kind,
      distanceMeters: est.distanceMeters,
      durationMin: est.durationMin,
      fareIdr: est.fareIdr,
      dipml: est.dipml,
    };
  });
}

interface SearchProfile {
  id: string;
  walkPenalty: number;
  transferPenalty: number;
  farePenaltyPer1k: number;
  timePenaltyPerMin: number;
  mikrotransPenalty: number;
  crowdHubPenalty: number;
  closedLinePenalty: number;
  nightBonus: number;
  maxTransfers: number;
}

const SEARCH_PROFILES: SearchProfile[] = [
  {
    id: 'balanced',
    walkPenalty: 0.018,
    transferPenalty: 9,
    farePenaltyPer1k: 0.45,
    timePenaltyPerMin: 1.0,
    mikrotransPenalty: 3.5,
    crowdHubPenalty: 0,
    closedLinePenalty: 90,
    nightBonus: 0,
    maxTransfers: 2,
  },
  {
    id: 'fastest',
    walkPenalty: 0.008,
    transferPenalty: 5,
    farePenaltyPer1k: 0.1,
    timePenaltyPerMin: 1.5,
    mikrotransPenalty: 8,
    crowdHubPenalty: 0,
    closedLinePenalty: 120,
    nightBonus: 0,
    maxTransfers: 3,
  },
  {
    id: 'cheapest',
    walkPenalty: 0.012,
    transferPenalty: 4,
    farePenaltyPer1k: 2.2,
    timePenaltyPerMin: 0.45,
    mikrotransPenalty: -2.0,
    crowdHubPenalty: 0,
    closedLinePenalty: 80,
    nightBonus: 0,
    maxTransfers: 3,
  },
  {
    id: 'least-walk',
    walkPenalty: 0.085,
    transferPenalty: 10,
    farePenaltyPer1k: 0.25,
    timePenaltyPerMin: 0.85,
    mikrotransPenalty: 0,
    crowdHubPenalty: 0,
    closedLinePenalty: 95,
    nightBonus: 0,
    maxTransfers: 2,
  },
  {
    id: 'fewest-transfers',
    walkPenalty: 0.02,
    transferPenalty: 38,
    farePenaltyPer1k: 0.3,
    timePenaltyPerMin: 0.9,
    mikrotransPenalty: 4,
    crowdHubPenalty: 0,
    closedLinePenalty: 95,
    nightBonus: 0,
    maxTransfers: 2,
  },
  {
    id: 'calm',
    walkPenalty: 0.022,
    transferPenalty: 16,
    farePenaltyPer1k: 0.3,
    timePenaltyPerMin: 0.95,
    mikrotransPenalty: 2,
    crowdHubPenalty: 22,
    closedLinePenalty: 95,
    nightBonus: 0,
    maxTransfers: 2,
  },
  {
    id: 'night-safe',
    walkPenalty: 0.016,
    transferPenalty: 9,
    farePenaltyPer1k: 0.35,
    timePenaltyPerMin: 1.0,
    mikrotransPenalty: 6,
    crowdHubPenalty: 0,
    closedLinePenalty: 260,
    nightBonus: -14,
    maxTransfers: 2,
  },
];

interface SearchState {
  key: string;
  stopId: string;
  lineId: string | null;
  transfersUsed: number;
  cost: number;
  prev: SearchState | null;
  edge: GraphEdge | null;
  accessOption?: AccessOption;
}

function searchGraph(
  origins: AccessOption[],
  destinations: AccessOption[],
  profile: SearchProfile,
  conditions: Set<ConditionId>,
  hour: number,
  afterHours: boolean,
  dipmlCtx: DipmlContext,
  lineFloodPenalty: ReadonlyMap<string, number>,
): { state: SearchState; egress: AccessOption } | null {
  if (origins.length === 0 || destinations.length === 0) return null;

  const heavyBags = conditions.has('heavyBags');
  const raining = conditions.has('raining');
  const transferWalkOpts = { heavyBags, raining, heavyRain: raining };

  const destMap = new Map<string, AccessOption>();
  for (const d of destinations) {
    const existing = destMap.get(d.stop.id);
    if (!existing || d.distanceMeters < existing.distanceMeters) {
      destMap.set(d.stop.id, d);
    }
  }

  const bestCost = new Map<string, number>();
  const heap: SearchState[] = [];
  const pushHeap = (node: SearchState) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].cost <= heap[i].cost) break;
      const tmp = heap[p];
      heap[p] = heap[i];
      heap[i] = tmp;
      i = p;
    }
  };
  const popHeap = (): SearchState => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < heap.length && heap[l].cost < heap[smallest].cost) smallest = l;
        if (r < heap.length && heap[r].cost < heap[smallest].cost) smallest = r;
        if (smallest === i) break;
        const tmp = heap[i];
        heap[i] = heap[smallest];
        heap[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  };

  for (const acc of origins) {
    const avgDur = (acc.durationMin[0] + acc.durationMin[1]) / 2;
    const avgFare = (acc.fareIdr[0] + acc.fareIdr[1]) / 2;
    const initCost =
      avgDur * profile.timePenaltyPerMin +
      (acc.kind === 'walk' ? acc.distanceMeters * profile.walkPenalty : 0) +
      (avgFare / 1000) * profile.farePenaltyPer1k;

    const key = `${acc.stop.id}|START`;
    if ((bestCost.get(key) ?? Infinity) <= initCost) continue;
    bestCost.set(key, initCost);
    pushHeap({
      key,
      stopId: acc.stop.id,
      lineId: null,
      transfersUsed: 0,
      cost: initCost,
      prev: null,
      edge: null,
      accessOption: acc,
    });
  }

  let bestSolution: { state: SearchState; egress: AccessOption; totalCost: number } | null = null;
  let pops = 0;
  const MAX_POPS = 25000;

  while (heap.length > 0 && pops++ < MAX_POPS) {
    const cur = popHeap();

    if (cur.cost > (bestCost.get(cur.key) ?? Infinity)) continue;
    if (bestSolution && cur.cost >= bestSolution.totalCost) break;

    const egress = destMap.get(cur.stopId);
    if (egress && cur.lineId !== null) {
      const eDur = (egress.durationMin[0] + egress.durationMin[1]) / 2;
      const eFare = (egress.fareIdr[0] + egress.fareIdr[1]) / 2;
      const total =
        cur.cost +
        eDur * profile.timePenaltyPerMin +
        (egress.kind === 'walk' ? egress.distanceMeters * profile.walkPenalty : 0) +
        (eFare / 1000) * profile.farePenaltyPer1k;
      if (!bestSolution || total < bestSolution.totalCost) {
        bestSolution = { state: cur, egress, totalCost: total };
      }
    }

    const edges = ADJACENCY.get(cur.stopId);
    if (!edges) continue;

    for (const edge of edges) {
      if (edge.kind === 'transfer') {
        if (cur.lineId === null) continue; // don't walk-transfer before boarding first transit
        if (cur.transfersUsed >= profile.maxTransfers) continue;
        const walkRange = estimateWalkMinutes(edge.distanceMeters, transferWalkOpts);
        const walkMin = (walkRange[0] + walkRange[1]) / 2;
        const crowdExtra = CROWDED_HUB_IDS.has(edge.toId) ? profile.crowdHubPenalty : 0;
        const nextCost =
          cur.cost +
          walkMin * profile.timePenaltyPerMin +
          edge.distanceMeters * profile.walkPenalty +
          crowdExtra;
        const nextKey = `${edge.toId}|XFER`;
        if (nextCost < (bestCost.get(nextKey) ?? Infinity)) {
          bestCost.set(nextKey, nextCost);
          pushHeap({
            key: nextKey,
            stopId: edge.toId,
            lineId: null,
            transfersUsed: cur.transfersUsed + 1,
            cost: nextCost,
            prev: cur,
            edge,
          });
        }
        continue;
      }

      // Ride edge
      const line = LINE_BY_ID.get(edge.lineId);
      if (!line) continue;

      const isBoarding = cur.lineId !== edge.lineId;
      const extraTransfers =
        isBoarding && cur.lineId !== null ? 1 : 0;
      const nextTransfers = cur.transfersUsed + extraTransfers;
      if (nextTransfers > profile.maxTransfers) continue;

      const isOpen = isLineOpenAtHour(line, hour);
      const rideMin = estimateRideMinutes(line.mode, edge.distanceMeters, !isOpen);
      const fromStop = STOP_BY_ID.get(edge.fromId);
      const toStop = STOP_BY_ID.get(edge.toId);
      const edgeMidCoord: Coord | undefined =
        fromStop && toStop
          ? [(fromStop.coord[0] + toStop.coord[0]) / 2, (fromStop.coord[1] + toStop.coord[1]) / 2]
          : undefined;
      const lineMult = getLineTrafficMultiplier(line, dipmlCtx, edgeMidCoord);
      const avgRide = ((rideMin[0] + rideMin[1]) / 2) * lineMult;

      let addCost = avgRide * profile.timePenaltyPerMin;
      if (isBoarding) {
        const wait = getLineWaitRange(line, afterHours);
        const avgWait = (wait[0] + wait[1]) / 2;
        const baseFare = line.baseFareIdr / 1000;
        addCost += avgWait * 0.6 * profile.timePenaltyPerMin;
        addCost += baseFare * profile.farePenaltyPer1k;
        if (extraTransfers > 0) addCost += profile.transferPenalty;
        if (line.mode === 'mikrotrans') addCost += profile.mikrotransPenalty;
        if (!isOpen) addCost += profile.closedLinePenalty;
        if (afterHours && line.operatingHours.is24h) addCost += profile.nightBonus;
        if (isLineCfdActive(line, dipmlCtx)) {
          addCost += CFD_ADDED_MINUTES_TJ * profile.timePenaltyPerMin;
        }
        const floodPen = lineFloodPenalty.get(line.id) ?? 0;
        if (floodPen > 0) {
          addCost += floodPen * 0.5;
        }
      } else {
        // Small incremental distance fare weight
        addCost += ((line.farePerKmIdr ?? 0) * (edge.distanceMeters / 1000) / 1000) * profile.farePenaltyPer1k;
      }

      const nextCost = cur.cost + addCost;
      const nextKey = `${edge.toId}|${edge.lineId}`;
      if (nextCost < (bestCost.get(nextKey) ?? Infinity)) {
        bestCost.set(nextKey, nextCost);
        pushHeap({
          key: nextKey,
          stopId: edge.toId,
          lineId: edge.lineId,
          transfersUsed: nextTransfers,
          cost: nextCost,
          prev: cur,
          edge,
        });
      }
    }
  }

  return bestSolution ? { state: bestSolution.state, egress: bestSolution.egress } : null;
}

function makeAccessLeg(
  id: string,
  acc: AccessOption,
  fromName: string,
  fromCoord: Coord,
  toName: string,
  toCoord: Coord,
  targetLabelForDeepLink: string,
  kind: 'origin' | 'destination',
  dipmlCtx: DipmlContext,
): RouteLeg {
  if (acc.kind === 'walk') {
    const leg: RouteLeg = {
      id,
      mode: 'walk',
      color: MODE_COLORS.walk,
      fromName,
      toName,
      distanceMeters: acc.distanceMeters,
      durationMin: acc.durationMin,
      fareIdr: [0, 0],
      geometry: [fromCoord, toCoord],
    };
    const res = evaluateLegDipml(leg, undefined, dipmlCtx, acc.durationMin[0], acc.durationMin[1]);
    leg.dipml = res.dipml;
    return leg;
  }

  const deepKind = acc.kind === 'ojol_moto' ? 'moto' : 'car';
  return {
    id,
    mode: acc.kind,
    lineCode: acc.kind === 'ojol_moto' ? 'GoRide / GrabBike' : 'GoCar / GrabCar',
    lineName:
      acc.kind === 'ojol_moto'
        ? kind === 'origin'
          ? 'Motorcycle bridge to stop'
          : 'Motorcycle bridge to destination'
        : kind === 'origin'
          ? 'Car bridge to stop'
          : 'Car bridge to destination',
    color: MODE_COLORS[acc.kind],
    fromName,
    toName,
    distanceMeters: acc.distanceMeters,
    durationMin: acc.durationMin,
    fareIdr: acc.fareIdr,
    geometry: [fromCoord, toCoord],
    deepLink: buildOjolDeepLinks(fromCoord, fromName, toCoord, targetLabelForDeepLink, deepKind),
    dipml: acc.dipml,
  };
}

function materializeLegs(
  solution: { state: SearchState; egress: AccessOption },
  request: RouteRequest,
  conditions: Set<ConditionId>,
  hour: number,
  afterHours: boolean,
  dipmlCtx: DipmlContext,
  routeKey: string,
): RouteLeg[] {
  const heavyBags = conditions.has('heavyBags');
  const raining = conditions.has('raining');

  // Unwind chain forward
  const chain: SearchState[] = [];
  let ptr: SearchState | null = solution.state;
  while (ptr) {
    chain.push(ptr);
    ptr = ptr.prev;
  }
  chain.reverse();

  const startState = chain[0];
  const originAccess = startState.accessOption!;
  const legs: RouteLeg[] = [];
  let legCounter = 0;

  if (originAccess.distanceMeters >= 35) {
    legs.push(
      makeAccessLeg(
        `${routeKey}-l${legCounter++}`,
        originAccess,
        request.origin.label,
        request.origin.coord,
        originAccess.stop.name,
        originAccess.stop.coord,
        originAccess.stop.name,
        'origin',
        dipmlCtx,
      ),
    );
  }

  // Collapse consecutive ride edges on the same line
  let runLineId: string | null = null;
  let runStartStopId: string | null = null;
  let runEndStopId: string | null = null;
  let runStops = 0;
  let runDist = 0;

  const flushRun = () => {
    if (!runLineId || !runStartStopId || !runEndStopId) return;
    const line = LINE_BY_ID.get(runLineId);
    const fromStop = STOP_BY_ID.get(runStartStopId);
    const toStop = STOP_BY_ID.get(runEndStopId);
    if (!line || !fromStop || !toStop) return;

    const sliced = slicePolylineBetweenCoords(
      line.paths[0],
      fromStop.coord,
      toStop.coord,
      { isLoop: line.isLoop, oneWay: line.oneWay },
    );
    const dist = Math.max(runDist, sliced.distanceMeters);
    const closedWarning = !isLineOpenAtHour(line, hour);
    const baseDurationMin = estimateRideMinutes(line.mode, dist, closedWarning);
    const waitMin = getLineWaitRange(line, afterHours);
    const fareIdr = estimateTransitLegFare(line, dist);

    const leg: RouteLeg = {
      id: `${routeKey}-l${legCounter++}`,
      mode: line.mode,
      lineId: line.id,
      lineCode: line.code,
      lineName: line.name,
      color: line.color,
      fromName: fromStop.name,
      toName: toStop.name,
      stopCount: Math.max(1, runStops),
      distanceMeters: Math.round(dist),
      durationMin: baseDurationMin,
      waitMin,
      fareIdr,
      geometry: sliced.geometry,
      isHailAnywhere: line.mode === 'mikrotrans' ? true : undefined,
      directionHint: line.directionNote,
      lowConfidenceWait: line.mode === 'mikrotrans' ? true : undefined,
      closedWarning: closedWarning ? true : undefined,
    };

    const dipmlRes = evaluateLegDipml(
      leg,
      line,
      dipmlCtx,
      baseDurationMin[0],
      baseDurationMin[1],
      0,
      0,
    );
    leg.durationMin = dipmlRes.durationMin;
    leg.dipml = dipmlRes.dipml;
    legs.push(leg);

    runLineId = null;
    runStartStopId = null;
    runEndStopId = null;
    runStops = 0;
    runDist = 0;
  };

  for (let i = 1; i < chain.length; i++) {
    const edge = chain[i].edge;
    if (!edge) continue;

    if (edge.kind === 'transfer') {
      flushRun();
      const fromStop = STOP_BY_ID.get(edge.fromId);
      const toStop = STOP_BY_ID.get(edge.toId);
      if (fromStop && toStop && edge.distanceMeters >= 25) {
        const segRain = getSegmentRainState(fromStop.coord, toStop.coord, dipmlCtx);
        const walkDur = estimateWalkMinutes(edge.distanceMeters, {
          heavyBags,
          raining: raining || segRain.raining,
          heavyRain: raining || segRain.heavyRain,
        });
        const walkLeg: RouteLeg = {
          id: `${routeKey}-l${legCounter++}`,
          mode: 'walk',
          color: MODE_COLORS.walk,
          fromName: fromStop.name,
          toName: toStop.name,
          distanceMeters: edge.distanceMeters,
          durationMin: walkDur,
          fareIdr: [0, 0],
          geometry: [fromStop.coord, toStop.coord],
        };
        walkLeg.dipml = evaluateLegDipml(walkLeg, undefined, dipmlCtx, walkDur[0], walkDur[1]).dipml;
        legs.push(walkLeg);
      }
      continue;
    }

    // Ride edge
    if (runLineId === edge.lineId) {
      runEndStopId = edge.toId;
      runStops += 1;
      runDist += edge.distanceMeters;
    } else {
      flushRun();
      runLineId = edge.lineId;
      runStartStopId = edge.fromId;
      runEndStopId = edge.toId;
      runStops = 1;
      runDist = edge.distanceMeters;
    }
  }
  flushRun();

  const egress = solution.egress;
  if (egress.distanceMeters >= 35) {
    legs.push(
      makeAccessLeg(
        `${routeKey}-l${legCounter++}`,
        egress,
        egress.stop.name,
        egress.stop.coord,
        request.destination.label,
        request.destination.coord,
        request.destination.label,
        'destination',
        dipmlCtx,
      ),
    );
  }

  return legs;
}

const JAKLINGKO_FARE_CAP_IDR = 10000;

function summarizeLegs(legs: RouteLeg[]): {
  totalDurationMin: [number, number];
  totalFareIdr: [number, number];
  totalWalkMeters: number;
  transfers: number;
  jaklingkoCapped: boolean;
} {
  let durLow = 0;
  let durHigh = 0;
  let transitFareLow = 0;
  let transitFareHigh = 0;
  let ojolFareLow = 0;
  let ojolFareHigh = 0;
  let totalWalkMeters = 0;
  let rideLegCount = 0;
  let prevNonWalkMode: TransitMode | null = null;
  let hasTj = false;
  let hasMrtOrLrt = false;

  let transitWaitCount = 0;
  for (const leg of legs) {
    if (leg.waitMin) {
      transitWaitCount += 1;
      durLow += leg.durationMin[0] + Math.round(leg.waitMin[0] * 0.4);
      // Avoid stacking simultaneous worst-case waits linearly across multi-transfer routes
      const highWaitShare = transitWaitCount === 1 ? 0.78 : 0.55;
      durHigh +=
        leg.durationMin[1] +
        Math.round((leg.waitMin[0] * (1 - highWaitShare) + leg.waitMin[1] * highWaitShare));
    } else {
      durLow += leg.durationMin[0];
      durHigh += leg.durationMin[1];
    }
    if (leg.mode === 'walk') {
      totalWalkMeters += leg.distanceMeters;
      continue;
    }
    rideLegCount += 1;
    if (leg.mode === 'ojol_moto' || leg.mode === 'ojol_car') {
      ojolFareLow += leg.fareIdr[0];
      ojolFareHigh += leg.fareIdr[1];
    } else if (leg.mode === 'tj') {
      hasTj = true;
      // Consecutive TransJakarta legs (ignoring walk transfers) share one Rp3,500 fare.
      if (prevNonWalkMode !== 'tj') {
        transitFareLow += leg.fareIdr[0];
        transitFareHigh += leg.fareIdr[1];
      }
    } else if (leg.mode === 'mrt' || leg.mode === 'lrt') {
      hasMrtOrLrt = true;
      transitFareLow += leg.fareIdr[0];
      transitFareHigh += leg.fareIdr[1];
    } else {
      transitFareLow += leg.fareIdr[0];
      transitFareHigh += leg.fareIdr[1];
    }
    prevNonWalkMode = leg.mode;
  }

  const jaklingkoCapped = hasTj && hasMrtOrLrt && transitFareHigh > JAKLINGKO_FARE_CAP_IDR;
  const finalTransitLow = jaklingkoCapped
    ? Math.min(transitFareLow, JAKLINGKO_FARE_CAP_IDR)
    : transitFareLow;

  return {
    totalDurationMin: [Math.max(1, durLow), Math.max(durLow + 1, durHigh)],
    totalFareIdr: [finalTransitLow + ojolFareLow, transitFareHigh + ojolFareHigh],
    totalWalkMeters: Math.round(totalWalkMeters),
    transfers: Math.max(0, rideLegCount - 1),
    jaklingkoCapped,
  };
}

/** Canonical signature of a route's non-walk legs for deduplication, pinning, and diffing. */
export function signatureOfLegs(legs: RouteLeg[]): string {
  return legs
    .filter((l) => l.mode !== 'walk')
    .map((l) => l.lineId ?? l.mode)
    .join('>');
}

function routeSignatureOrWalk(route: RouteOption): string {
  return signatureOfLegs(route.legs) || 'walk-only';
}

function midEtaMin(route: RouteOption): number {
  return (route.totalDurationMin[0] + route.totalDurationMin[1]) / 2;
}

function primaryTransitMode(route: RouteOption): TransitMode {
  return route.legs.find((l) => l.mode !== 'walk')?.mode ?? 'walk';
}

export interface DiffRouteChangesOptions {
  pinnedSignature?: string | null;
  mode: 'override' | 'accurate' | 'undo';
}

/**
 * Compare previous and recomputed route lists by canonical leg signature (never raw `id`).
 * Used by inline Route Steps / Route Options weather confirmation notices.
 */
export function diffRouteChanges(
  prevRoutes: RouteOption[],
  nextRoutes: RouteOption[],
  opts: DiffRouteChangesOptions,
): RouteChangeDiff {
  const prevTop = prevRoutes[0] ?? null;
  const nextTop = nextRoutes[0] ?? null;
  const topPickChanged = Boolean(
    prevTop && nextTop && routeSignatureOrWalk(prevTop) !== routeSignatureOrWalk(nextTop),
  );
  const orderChanged =
    prevRoutes.map(routeSignatureOrWalk).join('|') !==
    nextRoutes.map(routeSignatureOrWalk).join('|');

  let pinnedRank: RouteChangeDiff['pinnedRank'] = null;
  let pinnedEtaDeltaMin: number | null = null;
  let modeSwapped: RouteChangeDiff['modeSwapped'] = null;

  const pinnedSig = opts.pinnedSignature || null;
  const prevPinnedIdx = pinnedSig
    ? prevRoutes.findIndex((r) => routeSignatureOrWalk(r) === pinnedSig)
    : -1;
  const nextPinnedIdx = pinnedSig
    ? nextRoutes.findIndex((r) => routeSignatureOrWalk(r) === pinnedSig)
    : -1;

  if (prevPinnedIdx >= 0) {
    pinnedRank = {
      from: prevPinnedIdx + 1,
      to: nextPinnedIdx >= 0 ? nextPinnedIdx + 1 : null,
    };
    if (nextPinnedIdx >= 0) {
      pinnedEtaDeltaMin = Math.round(
        midEtaMin(nextRoutes[nextPinnedIdx]) - midEtaMin(prevRoutes[prevPinnedIdx]),
      );
    } else if (nextTop) {
      const fromMode = primaryTransitMode(prevRoutes[prevPinnedIdx]);
      const toMode = primaryTransitMode(nextTop);
      modeSwapped = { from: fromMode, to: toMode };
    }
  } else if (topPickChanged && prevTop && nextTop) {
    const fromMode = primaryTransitMode(prevTop);
    const toMode = primaryTransitMode(nextTop);
    if (fromMode !== toMode) {
      modeSwapped = { from: fromMode, to: toMode };
    }
  }

  const topEtaDeltaMin =
    prevTop && nextTop ? Math.round(midEtaMin(nextTop) - midEtaMin(prevTop)) : null;

  const changed =
    topPickChanged ||
    orderChanged ||
    Boolean(modeSwapped) ||
    Math.abs(pinnedEtaDeltaMin ?? 0) >= 2 ||
    Math.abs(topEtaDeltaMin ?? 0) >= 2;

  let noticeKind: RouteChangeDiff['noticeKind'];
  if (opts.mode === 'accurate') {
    noticeKind = 'accurate_ack';
  } else if (opts.mode === 'undo') {
    noticeKind = 'reverted';
  } else if (changed) {
    noticeKind = 'updated';
  } else {
    noticeKind = 'still_best';
  }

  return {
    noticeKind,
    changed,
    topPickChanged,
    orderChanged,
    modeSwapped,
    pinnedRank,
    pinnedEtaDeltaMin,
    topEtaDeltaMin,
  };
}

function legHasThunderstormCode(leg: RouteLeg): boolean {
  const code = leg.dipml?.weatherCode;
  return code === 95 || code === 97;
}

function legLiveWet(leg: RouteLeg, dipmlCtx: DipmlContext): boolean {
  if (dipmlCtx.userRaining) return false;
  if (dipmlCtx.hasPerLocationWeather) {
    return leg.dipml?.legRaining === true || Boolean(leg.dipml?.stormAlert);
  }
  return (dipmlCtx.applyRainDelays && dipmlCtx.rainTier !== 'none') || Boolean(leg.dipml?.stormAlert);
}

function legLiveHeavy(leg: RouteLeg, dipmlCtx: DipmlContext): boolean {
  if (dipmlCtx.userRaining) return false;
  if (dipmlCtx.hasPerLocationWeather) {
    return (
      leg.dipml?.legHeavyRain === true ||
      legHasThunderstormCode(leg) ||
      Boolean(leg.dipml?.stormAlert)
    );
  }
  return (
    (dipmlCtx.applyRainDelays && dipmlCtx.rainTier === 'heavy') ||
    Boolean(leg.dipml?.stormAlert)
  );
}

function pickViolationSource(legs: RouteLeg[]): WeatherSource {
  let best: WeatherSource = 'bmkg';
  let bestPrio = 0;
  for (const leg of legs) {
    const src = leg.dipml?.weatherSource;
    const prio = src === 'user_vote' ? 2 : src === 'bmkg' ? 1 : 0;
    if (prio > bestPrio) {
      bestPrio = prio;
      best = src ?? 'bmkg';
    }
  }
  return best;
}

function formatMotoRainSummary(
  source: WeatherSource,
  hasCapStormAlert: boolean,
  isThunderstormVote: boolean,
): LocalizedText {
  if (hasCapStormAlert) {
    return {
      en: 'Motorcycle ojol passes through an active storm alert',
      id: 'Ojol motor melewati peringatan badai aktif',
    };
  }
  if (isThunderstormVote) {
    if (source === 'user_vote') {
      return {
        en: 'Motorcycle ojol exposed to storm — Rain (you)',
        id: 'Ojol motor berisiko badai — Hujan (kamu)',
      };
    }
    return {
      en: 'Motorcycle ojol exposed to thunderstorm on this route',
      id: 'Ojol motor berisiko hujan petir (BMKG) di rute ini',
    };
  }
  if (source === 'user_vote') {
    return {
      en: 'Motorcycle ojol exposed to rain — Rain (you)',
      id: 'Ojol motor berisiko kehujanan — Hujan (kamu)',
    };
  }
  return {
    en: 'Motorcycle ojol exposed to live BMKG rain on this route',
    id: 'Ojol motor berisiko kehujanan (BMKG) di rute ini',
  };
}

function formatMikroRainSummary(source: WeatherSource): LocalizedText {
  if (source === 'user_vote') {
    return {
      en: 'Open-air curb wait for Mikrotrans — Rain (you)',
      id: 'Menunggu Mikrotrans di pinggir jalan — Hujan (kamu)',
    };
  }
  return {
    en: 'Open-air curb wait for Mikrotrans in live rain',
    id: 'Menunggu Mikrotrans di pinggir jalan saat hujan (BMKG)',
  };
}

function evaluateCandidate(
  id: string,
  legs: RouteLeg[],
  request: RouteRequest,
  conditions: Set<ConditionId>,
  hour: number,
  afterHours: boolean,
  dipmlCtx: DipmlContext,
): RouteOption {
  const { preferences } = request;
  const stats = summarizeLegs(legs);
  const violations: RuleViolation[] = [];

  const usesMoto = legs.some((l) => l.mode === 'ojol_moto');
  const usesCar = legs.some((l) => l.mode === 'ojol_car');
  const usesMikro = legs.some((l) => l.mode === 'mikrotrans');
  const closedLegs = legs.filter((l) => l.closedWarning);

  // 1. Max walking distance
  if (stats.totalWalkMeters > preferences.maxWalkMeters) {
    const delta = stats.totalWalkMeters - preferences.maxWalkMeters;
    const isSoft = delta <= 350 || delta <= preferences.maxWalkMeters * 0.5;
    violations.push({
      rule: 'maxWalk',
      severity: isSoft ? 'soft' : 'hard',
      deltaValue: delta,
      summary: {
        en: `Walks ${stats.totalWalkMeters}m instead of ${preferences.maxWalkMeters}m (+${delta}m)`,
        id: `Jalan ${stats.totalWalkMeters}m, batas ${preferences.maxWalkMeters}m (+${delta}m)`,
      },
    });
  }

  // 2. Ojol motorcycle comfort
  if (usesMoto && !preferences.allowOjolMoto) {
    violations.push({
      rule: 'ojolMoto',
      severity: 'hard',
      summary: {
        en: 'Uses motorcycle ojol (turned off in preferences)',
        id: 'Pakai ojol motor (dimatikan di preferensi)',
      },
    });
  }

  // 3. Ojol car comfort
  if (usesCar && !preferences.allowOjolCar) {
    violations.push({
      rule: 'ojolCar',
      severity: 'hard',
      summary: {
        en: 'Uses GoCar / GrabCar (turned off in preferences)',
        id: 'Pakai GoCar / GrabCar (dimatikan di preferensi)',
      },
    });
  }

  // 4. Budget ceiling (check upper bound honestly)
  if (preferences.maxBudgetIdr !== null && stats.totalFareIdr[1] > preferences.maxBudgetIdr) {
    const delta = stats.totalFareIdr[1] - preferences.maxBudgetIdr;
    const isSoft = delta <= 10000 || delta <= preferences.maxBudgetIdr * 0.35;
    violations.push({
      rule: 'maxBudget',
      severity: isSoft ? 'soft' : 'hard',
      deltaValue: delta,
      summary: {
        en: `Up to ${formatIdrShort(stats.totalFareIdr[1])} instead of ${formatIdrShort(preferences.maxBudgetIdr)} (+${formatIdrShort(delta)})`,
        id: `Hingga ${formatIdrShort(stats.totalFareIdr[1])}, batas ${formatIdrShort(preferences.maxBudgetIdr)} (+${formatIdrShort(delta)})`,
      },
    });
  }

  // 5. Max transfers
  if (preferences.maxTransfers !== null && stats.transfers > preferences.maxTransfers) {
    const delta = stats.transfers - preferences.maxTransfers;
    violations.push({
      rule: 'maxTransfers',
      severity: delta === 1 ? 'soft' : 'hard',
      deltaValue: delta,
      summary: {
        en: `${stats.transfers} transfer${stats.transfers > 1 ? 's' : ''} instead of ${preferences.maxTransfers} (+${delta})`,
        id: `${stats.transfers} transit, batas ${preferences.maxTransfers} (+${delta})`,
      },
    });
  }

  // 6. Trip condition checks (manual chips + live/local-override rain or storm exposure on route legs)
  const manualRaining = conditions.has('raining');
  const coarseLiveRain =
    !manualRaining &&
    !dipmlCtx.hasPerLocationWeather &&
    dipmlCtx.applyRainDelays &&
    dipmlCtx.rainTier !== 'none';
  const coarseLiveHeavy =
    !manualRaining &&
    !dipmlCtx.hasPerLocationWeather &&
    dipmlCtx.applyRainDelays &&
    dipmlCtx.rainTier === 'heavy';
  const exposedMotoLegs = !manualRaining
    ? legs.filter((l) => l.mode === 'ojol_moto' && legLiveWet(l, dipmlCtx))
    : [];
  const liveMotoExposed = exposedMotoLegs.length > 0;
  const liveMotoCapStorm = exposedMotoLegs.some((l) => Boolean(l.dipml?.stormAlert));
  const liveMotoThunderstorm = exposedMotoLegs.some((l) => legHasThunderstormCode(l));
  const exposedMikroLegs = !manualRaining
    ? legs.filter((l) => l.mode === 'mikrotrans' && legLiveWet(l, dipmlCtx))
    : [];
  const liveMikroExposed = exposedMikroLegs.length > 0;
  const liveRouteWet =
    !manualRaining && (legs.some((l) => legLiveWet(l, dipmlCtx)) || coarseLiveRain);
  const liveRouteHeavy =
    !manualRaining && (legs.some((l) => legLiveHeavy(l, dipmlCtx)) || coarseLiveHeavy);

  if (manualRaining) {
    if (usesMoto) {
      violations.push({
        rule: 'conditionConflict',
        severity: 'hard',
        summary: {
          en: 'Motorcycle ojol exposed to rain',
          id: 'Ojol motor kehujanan di jalan',
        },
      });
    } else if (usesMikro) {
      violations.push({
        rule: 'conditionConflict',
        severity: 'soft',
        summary: {
          en: 'Open-air curb wait for Mikrotrans in rain',
          id: 'Menunggu Mikrotrans di pinggir jalan saat hujan',
        },
      });
    }
  } else if (liveMotoExposed) {
    violations.push({
      rule: 'conditionConflict',
      severity: 'hard',
      summary: formatMotoRainSummary(
        pickViolationSource(exposedMotoLegs),
        liveMotoCapStorm,
        liveMotoThunderstorm,
      ),
    });
  } else if (liveMikroExposed) {
    violations.push({
      rule: 'conditionConflict',
      severity: 'soft',
      summary: formatMikroRainSummary(pickViolationSource(exposedMikroLegs)),
    });
  }

  if (conditions.has('heavyBags') && usesMoto) {
    violations.push({
      rule: 'conditionConflict',
      severity: 'hard',
      summary: {
        en: 'Motorcycle ojol is hard with heavy bags',
        id: 'Ojol motor sulit untuk barang bawaan berat',
      },
    });
  }

  // 7. Operating-hours / late-night service check
  if (closedLegs.length > 0) {
    const closedNames = closedLegs.map((l) => l.lineCode ?? l.lineName ?? l.mode).join(', ');
    violations.push({
      rule: 'nightService',
      severity: 'hard',
      summary: {
        en: `${closedNames} likely closed at ${formatHourWib(hour)}`,
        id: `${closedNames} kemungkinan tutup pukul ${formatHourWib(hour)}`,
      },
    });
  }

  // Assign tier strictly per PRD Fallback Guarantee Ladder
  let tier: RouteTier = 'best_match';
  if (violations.length === 1) {
    tier = 'close_alternative';
  } else if (violations.length >= 2) {
    tier = 'fallback';
  }

  // Compute personalized ranking score (lower = better)
  const avgDur = (stats.totalDurationMin[0] + stats.totalDurationMin[1]) / 2;
  const avgFare = (stats.totalFareIdr[0] + stats.totalFareIdr[1]) / 2;

  const usesTransit = legs.some(
    (l) => l.mode !== 'walk' && l.mode !== 'ojol_moto' && l.mode !== 'ojol_car',
  );
  const isDirectOjol = !usesTransit && (usesMoto || usesCar);

  let score = avgDur * 1.35 + avgFare / 2000 + stats.totalWalkMeters / 210 + stats.transfers * 6;

  const hasConditions = conditions.size > 0;

  // Keep DipJKT transit-first on normal daytime trips with no active conditions;
  // when real-world conditions (rain, hurry, heavy bags, avoid crowds) are active,
  // drop the transit-first bias so condition-optimal options compete fairly.
  if (isDirectOjol && !hasConditions && !afterHours) {
    score += 18;
  }

  if (conditions.has('inHurry')) {
    score += avgDur * 1.9 + (usesMikro ? 18 : 0);
  }

  if (manualRaining) {
    score += stats.totalWalkMeters / 70 + (usesMoto ? 80 : 0) + (usesMikro ? 18 : 0) + (usesCar ? -12 : 0);
  } else if (liveRouteWet) {
    if (liveRouteHeavy) {
      score +=
        stats.totalWalkMeters / 85 +
        (liveMotoExposed ? 70 : 0) +
        (liveMikroExposed ? 16 : 0) +
        (usesCar ? -12 : 0);
    } else {
      score +=
        stats.totalWalkMeters / 110 +
        (liveMotoExposed ? 55 : 0) +
        (liveMikroExposed ? 12 : 0) +
        (usesCar ? -10 : 0);
    }
  }
  if (conditions.has('heavyBags')) {
    score += stats.totalWalkMeters / 60 + stats.transfers * 18 + (usesMoto ? 75 : 0) + (usesCar ? -14 : 0);
  }
  if (conditions.has('avoidCrowds')) {
    const touchesCrowded = legs.some(
      (l) => CROWDED_HUB_NAMES.has(l.fromName) || CROWDED_HUB_NAMES.has(l.toName),
    );
    score += (touchesCrowded ? 38 : 0) + stats.transfers * 14 + (usesMikro ? 12 : 0) + (isDirectOjol ? -8 : 0);
  }
  if (afterHours && closedLegs.length === 0) {
    score -= 20;
  }

  // Keep saved preference violations honest in `violations`/`tier`, but soften their
  // ranking penalty sharply when active trip conditions are toggled so immediate
  // conditions (rain, hurry, heavy bags, crowds) strictly win over saved preferences.
  const prefPenaltyScale = hasConditions ? PREF_PENALTY_SCALE_WITH_CONDITIONS : 1.0;
  for (const v of violations) {
    if (v.rule === 'nightService') score += 140;
    else if (v.rule === 'conditionConflict') continue;
    else if (v.rule === 'ojolMoto' || v.rule === 'ojolCar') score += 95 * prefPenaltyScale;
    else if (v.severity === 'hard') score += 45 * prefPenaltyScale;
    else score += 18 * prefPenaltyScale;
  }

  // Contextual summary note (honest microcopy)
  let summaryNote: LocalizedText | undefined;
  if (closedLegs.length > 0) {
    summaryNote = {
      en: `Outside typical hours (${formatHourWib(hour)} WIB). Prefer 24h TransJakarta or ride-hailing.`,
      id: `Di luar jam operasional biasa (${formatHourWib(hour)} WIB). Utamakan TransJakarta 24 jam atau ojol.`,
    };
  } else if (
    afterHours &&
    legs.some((l) => Boolean(l.lineId && LINE_BY_ID.get(l.lineId)?.operatingHours.is24h === true))
  ) {
    summaryNote = {
      en: 'Uses 24-hour night TransJakarta (AMARI) — expect 20–30 min gaps between buses.',
      id: 'Memakai koridor malam TransJakarta (AMARI) 24 jam — jarak antar bus sekitar 20–30 menit.',
    };
  } else if (stats.jaklingkoCapped) {
    summaryNote = {
      en: 'Up to Rp10k transit cap with JakLingko card/app (TJ + MRT/LRT).',
      id: 'Tarif transum maks Rp10rb dengan kartu/aplikasi JakLingko (TJ + MRT/LRT).',
    };
  } else if (conditions.has('avoidCrowds')) {
    summaryNote = {
      en: 'Ranked to soften known peak hubs (v1 has no live crowd sensors).',
      id: 'Diurutkan untuk menghindari simpul padat umum (v1 belum punya sensor keramaian langsung).',
    };
  } else if (usesMikro && !conditions.has('raining') && !liveMikroExposed) {
    summaryNote = {
      en: 'Includes a one-way Mikrotrans loop — hail from the marked curb; waits vary more than rail.',
      id: 'Melewati loop Mikrotrans satu arah — setop dari sisi jalan yang ditandai; waktu tunggu lebih bervariasi.',
    };
  }

  const { summary: dipmlSummary, scorePenalty: dipmlScorePenalty } = summarizeRouteDipml(
    legs,
    dipmlCtx,
    request.origin.coord,
    request.destination.coord,
  );
  score += dipmlScorePenalty;

  return {
    id,
    tier,
    legs,
    totalDurationMin: stats.totalDurationMin,
    totalFareIdr: stats.totalFareIdr,
    totalWalkMeters: stats.totalWalkMeters,
    transfers: stats.transfers,
    violations,
    tags: [],
    score: Math.round(score * 10) / 10,
    summaryNote,
    dipml: dipmlSummary,
  };
}

function buildConflictNotes(
  preferences: Preferences,
  conditions: Set<ConditionId>,
): LocalizedText[] {
  const notes: LocalizedText[] = [];

  if (conditions.has('raining') && conditions.has('inHurry') && !preferences.allowOjolCar) {
    notes.push({
      en: 'Rain + In a hurry conflict: motorcycle ojol is discouraged in rain and cars are turned off, so covered rail/BRT leads with fallback time trade-offs noted.',
      id: 'Konflik Hujan + Buru-buru: ojol motor dihindari saat hujan dan mobil dimatikan, jadi kereta/BRT tertutup diprioritaskan dengan selisih waktu tertulis jelas.',
    });
  }

  if (
    conditions.has('heavyBags') &&
    !preferences.allowOjolCar &&
    preferences.maxWalkMeters <= 500
  ) {
    notes.push({
      en: 'Heavy bags + short walk without car access limits options; DipJKT shows low-transfer transit plus any car fallback with its preference label.',
      id: 'Barang berat + batas jalan pendek tanpa opsi mobil membatasi rute; DipJKT menampilkan transit minim pindah serta alternatif mobil berlabel jelas.',
    });
  }

  return notes;
}

function assignTags(routes: RouteOption[]): void {
  const openRoutes = routes.filter(
    (r) => !r.violations.some((v) => v.rule === 'nightService'),
  );
  const pool = openRoutes.length > 0 ? openRoutes : routes;
  if (pool.length === 0) return;

  const pickBest = (cmp: (a: RouteOption, b: RouteOption) => number): RouteOption =>
    [...pool].sort(cmp)[0];

  const fastest = pickBest(
    (a, b) =>
      a.totalDurationMin[0] +
      a.totalDurationMin[1] -
      (b.totalDurationMin[0] + b.totalDurationMin[1]),
  );
  const cheapest = pickBest(
    (a, b) =>
      a.totalFareIdr[0] +
      a.totalFareIdr[1] -
      (b.totalFareIdr[0] + b.totalFareIdr[1]) ||
      a.totalDurationMin[0] - b.totalDurationMin[0],
  );
  const leastWalk = pickBest(
    (a, b) => a.totalWalkMeters - b.totalWalkMeters || a.score - b.score,
  );
  const fewestTransfers = pickBest(
    (a, b) => a.transfers - b.transfers || a.score - b.score,
  );

  const assign = (route: RouteOption, tag: RouteTag) => {
    if (!route.tags.includes(tag)) route.tags.push(tag);
  };

  assign(fastest, 'fastest');
  assign(cheapest, 'cheapest');
  assign(leastWalk, 'leastWalk');
  assign(fewestTransfers, 'fewestTransfers');
}

const TIER_ORDER: Record<RouteTier, number> = {
  best_match: 0,
  close_alternative: 1,
  fallback: 2,
};

const PREF_PENALTY_SCALE_WITH_CONDITIONS = 0.15;

function isClosedRoute(r: RouteOption): number {
  return r.violations.some((v) => v.rule === 'nightService') ? 1 : 0;
}

function conditionConflictLevel(r: RouteOption): number {
  let level = 0;
  for (const v of r.violations) {
    if (v.rule !== 'conditionConflict') continue;
    if (v.severity === 'hard') return 2;
    level = 1;
  }
  return level;
}

function compareRoutes(a: RouteOption, b: RouteOption, hasConditions: boolean): number {
  if (hasConditions) {
    return (
      isClosedRoute(a) - isClosedRoute(b) ||
      conditionConflictLevel(a) - conditionConflictLevel(b) ||
      a.score - b.score ||
      TIER_ORDER[a.tier] - TIER_ORDER[b.tier]
    );
  }
  return TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || a.score - b.score;
}

/**
 * Main personalized multimodal routing entrypoint.
 * Drop-in mock mirror for the future Rust/Axum `POST /api/route` endpoint.
 */
export function routeTrip(request: RouteRequest): RouteResponse {
  const conditions = new Set<ConditionId>(request.conditions);
  const dipmlCtx = buildDipmlContext(request, conditions);
  const hour = dipmlCtx.hour;
  const afterHours = isAfterHoursJakarta(hour);
  const conflictNotes = buildConflictNotes(request.preferences, conditions);

  const straightDist = Math.round(haversineMeters(request.origin.coord, request.destination.coord));

  // Trivial same-spot trip fallback
  if (straightDist < 120) {
    const walkLeg: RouteLeg = {
      id: 'direct-short-l0',
      mode: 'walk',
      color: MODE_COLORS.walk,
      fromName: request.origin.label,
      toName: request.destination.label,
      distanceMeters: Math.max(0, straightDist),
      durationMin: [0, 1],
      fareIdr: [0, 0],
      geometry: [request.origin.coord, request.destination.coord],
    };
    walkLeg.dipml = evaluateLegDipml(walkLeg, undefined, dipmlCtx, 0, 1).dipml;
    const option = evaluateCandidate(
      'route-same-spot',
      [walkLeg],
      request,
      conditions,
      hour,
      afterHours,
      dipmlCtx,
    );
    assignTags([option]);
    return {
      request,
      routes: [option],
      conflictNotes,
      isAfterHours: afterHours,
      generatedAt: new Date().toISOString(),
      engine: 'mock-client-v1',
    };
  }

  const candidateLegs: { key: string; legs: RouteLeg[] }[] = [];

  // Family A: Direct walk (if under 2.8km)
  if (straightDist <= 2800) {
    const directWalkRain = getSegmentRainState(
      request.origin.coord,
      request.destination.coord,
      dipmlCtx,
    );
    const walkDur = estimateWalkMinutes(straightDist, {
      heavyBags: conditions.has('heavyBags'),
      raining: conditions.has('raining') || directWalkRain.raining,
      heavyRain: conditions.has('raining') || directWalkRain.heavyRain,
    });
    const walkLeg: RouteLeg = {
      id: 'walk-direct-l0',
      mode: 'walk',
      color: MODE_COLORS.walk,
      fromName: request.origin.label,
      toName: request.destination.label,
      distanceMeters: Math.round(straightDist * 1.18),
      durationMin: walkDur,
      fareIdr: [0, 0],
      geometry: [request.origin.coord, request.destination.coord],
    };
    walkLeg.dipml = evaluateLegDipml(walkLeg, undefined, dipmlCtx, walkDur[0], walkDur[1]).dipml;
    candidateLegs.push({
      key: 'walk-direct',
      legs: [walkLeg],
    });
  }

  // Family B: Direct Gojek/Grab options
  const motoDirect = buildOjolEstimateWithDipml(
    'ojol_moto',
    straightDist,
    request.origin.coord,
    request.destination.coord,
    conditions,
    afterHours,
    dipmlCtx,
  );
  candidateLegs.push({
    key: 'ojol-moto-direct',
    legs: [
      {
        id: 'ojol-moto-direct-l0',
        mode: 'ojol_moto',
        lineCode: 'GoRide / GrabBike',
        lineName: 'Direct motorcycle ride-hail',
        color: MODE_COLORS.ojol_moto,
        fromName: request.origin.label,
        toName: request.destination.label,
        distanceMeters: motoDirect.distanceMeters,
        durationMin: motoDirect.durationMin,
        fareIdr: motoDirect.fareIdr,
        geometry: [request.origin.coord, request.destination.coord],
        deepLink: buildOjolDeepLinks(
          request.origin.coord,
          request.origin.label,
          request.destination.coord,
          request.destination.label,
          'moto',
        ),
        dipml: motoDirect.dipml,
      },
    ],
  });

  const carDirect = buildOjolEstimateWithDipml(
    'ojol_car',
    straightDist,
    request.origin.coord,
    request.destination.coord,
    conditions,
    afterHours,
    dipmlCtx,
  );
  candidateLegs.push({
    key: 'ojol-car-direct',
    legs: [
      {
        id: 'ojol-car-direct-l0',
        mode: 'ojol_car',
        lineCode: 'GoCar / GrabCar',
        lineName: 'Direct car ride-hail',
        color: MODE_COLORS.ojol_car,
        fromName: request.origin.label,
        toName: request.destination.label,
        distanceMeters: carDirect.distanceMeters,
        durationMin: carDirect.durationMin,
        fareIdr: carDirect.fareIdr,
        geometry: [request.origin.coord, request.destination.coord],
        deepLink: buildOjolDeepLinks(
          request.origin.coord,
          request.origin.label,
          request.destination.coord,
          request.destination.label,
          'car',
        ),
        dipml: carDirect.dipml,
      },
    ],
  });

  // Precompute line-level flood penalty map once when active flood zones are present.
  const lineFloodPenalty = new Map<string, number>();
  if (dipmlCtx.floodZones.length > 0) {
    for (const line of TRANSIT_LINES) {
      const pen = lineMaxFloodPenalty(line, dipmlCtx);
      if (pen > 0) lineFloodPenalty.set(line.id, pen);
    }
  }

  // Family C: Multimodal Transit Graph Search across access combos
  const walkOrigin = buildAccessOptions(request.origin.coord, 'walk', conditions, afterHours, dipmlCtx, false);
  const walkDest = buildAccessOptions(request.destination.coord, 'walk', conditions, afterHours, dipmlCtx, true);
  const motoOrigin = buildAccessOptions(request.origin.coord, 'ojol_moto', conditions, afterHours, dipmlCtx, false);
  const motoDest = buildAccessOptions(request.destination.coord, 'ojol_moto', conditions, afterHours, dipmlCtx, true);
  const carOrigin = buildAccessOptions(request.origin.coord, 'ojol_car', conditions, afterHours, dipmlCtx, false);
  const carDest = buildAccessOptions(request.destination.coord, 'ojol_car', conditions, afterHours, dipmlCtx, true);

  const accessCombos: { label: string; origins: AccessOption[]; dests: AccessOption[] }[] = [
    { label: 'w-w', origins: walkOrigin, dests: walkDest },
    { label: 'm-w', origins: motoOrigin, dests: walkDest },
    { label: 'w-m', origins: walkOrigin, dests: motoDest },
    { label: 'c-w', origins: carOrigin, dests: walkDest },
    { label: 'w-c', origins: walkOrigin, dests: carDest },
  ];

  // For long trips where both ends are far from rail, include double-ojol bridge combo
  const nearestOriginDist = walkOrigin[0]?.distanceMeters ?? 9999;
  const nearestDestDist = walkDest[0]?.distanceMeters ?? 9999;
  if (nearestOriginDist > 600 && nearestDestDist > 600) {
    accessCombos.push({ label: 'm-m', origins: motoOrigin, dests: motoDest });
    accessCombos.push({ label: 'c-c', origins: carOrigin, dests: carDest });
  }

  for (const combo of accessCombos) {
    if (combo.origins.length === 0 || combo.dests.length === 0) continue;
    const profiles =
      combo.label === 'w-w'
        ? SEARCH_PROFILES
        : SEARCH_PROFILES.filter((p) =>
            ['balanced', 'fastest', 'cheapest', 'night-safe'].includes(p.id),
          );

    for (const profile of profiles) {
      const found = searchGraph(
        combo.origins,
        combo.dests,
        profile,
        conditions,
        hour,
        afterHours,
        dipmlCtx,
        lineFloodPenalty,
      );
      if (!found) continue;
      const key = `${combo.label}-${profile.id}`;
      const legs = materializeLegs(found, request, conditions, hour, afterHours, dipmlCtx, key);
      if (legs.some((l) => l.mode !== 'walk' && l.mode !== 'ojol_moto' && l.mode !== 'ojol_car')) {
        candidateLegs.push({ key, legs });
      }
    }
  }

  // Evaluate + deduplicate by ride/line signature (keeping better score)
  const dedup = new Map<string, RouteOption>();
  for (let i = 0; i < candidateLegs.length; i++) {
    const { key, legs } = candidateLegs[i];
    const evaluated = evaluateCandidate(
      `route-${key}`,
      legs,
      request,
      conditions,
      hour,
      afterHours,
      dipmlCtx,
    );
    const sig = signatureOfLegs(legs) || 'walk-only';
    const existing = dedup.get(sig);
    if (!existing || evaluated.score < existing.score) {
      dedup.set(sig, evaluated);
    }
  }

  const hasConditions = conditions.size > 0;
  const unsortedRoutes = Array.from(dedup.values());
  const hasLiveRainExposure =
    !hasConditions &&
    unsortedRoutes.some((r) => r.violations.some((v) => v.rule === 'conditionConflict'));
  const prioritizeConditions = hasConditions || hasLiveRainExposure;

  if (
    !conditions.has('raining') &&
    !request.preferences.allowOjolCar &&
    unsortedRoutes.some(
      (r) =>
        r.violations.some((v) => v.rule === 'conditionConflict' && v.severity === 'hard') &&
        r.legs.some((l) => l.mode === 'ojol_moto'),
    )
  ) {
    conflictNotes.push({
      en: 'Rain or storm alert affects motorcycle routes and cars are turned off, so covered transit leads with trade-offs noted.',
      id: 'Hujan atau peringatan badai mengenai rute ojol motor sementara mobil dimatikan, jadi transit tertutup diprioritaskan dengan selisih tertulis jelas.',
    });
  }

  const allRoutes = unsortedRoutes.sort((a, b) => compareRoutes(a, b, prioritizeConditions));

  // Pick a diverse set of up to MAX_RETURNED_ROUTES: keep best transit, best ojol-bridge, and up to 1 direct ojol
  const selected: RouteOption[] = [];
  const addUnique = (opt: RouteOption | undefined) => {
    if (!opt || selected.some((s) => s.id === opt.id)) return;
    selected.push(opt);
  };

  if (prioritizeConditions) {
    // Condition-first: always preserve the top 5 condition-ranked routes even if they bend saved preferences.
    for (const r of allRoutes.slice(0, 5)) {
      addUnique(r);
    }
    if (conditions.has('raining') || conditions.has('heavyBags') || hasLiveRainExposure) {
      addUnique(allRoutes.find((r) => r.id === 'route-ojol-car-direct'));
    }
  } else {
    // Top best_match routes first
    for (const r of allRoutes.filter((x) => x.tier === 'best_match').slice(0, 5)) {
      addUnique(r);
    }
  }
  // Ensure at least 1 pure public-transit route is represented when available
  addUnique(
    allRoutes.find(
      (r) =>
        r.legs.some((l) => l.mode !== 'walk' && l.mode !== 'ojol_moto' && l.mode !== 'ojol_car') &&
        !r.legs.some((l) => l.mode === 'ojol_moto' || l.mode === 'ojol_car'),
    ),
  );
  // Ensure at least 1 ojol-bridge hybrid appears when available
  addUnique(
    allRoutes.find(
      (r) =>
        r.legs.some((l) => l.mode === 'ojol_moto' || l.mode === 'ojol_car') &&
        r.legs.some((l) => l.mode !== 'walk' && l.mode !== 'ojol_moto' && l.mode !== 'ojol_car'),
    ),
  );
  // Fill remaining slots by tier/condition order & score
  for (const r of allRoutes) {
    if (selected.length >= MAX_RETURNED_ROUTES) break;
    addUnique(r);
  }

  selected.sort((a, b) => compareRoutes(a, b, prioritizeConditions));
  assignTags(selected);

  return {
    request,
    routes: selected,
    conflictNotes,
    isAfterHours: afterHours,
    generatedAt: new Date().toISOString(),
    engine: 'mock-client-v1',
  };
}
