import type {
  DataDrivenPropertyValueSpecification,
  ExpressionSpecification,
  GeoJSONSource,
  LayerSpecification,
  Map as MapLibreMap,
} from 'maplibre-gl';
import type { Coord, LineTier, RouteOption, Stop, TransitLine, TransitMode } from '../../types';
import type { RoadSnapResult } from '../../lib/roadRouter';

export type FilterableTransitMode = Exclude<TransitMode, 'walk' | 'ojol_moto' | 'ojol_car'>;

export const TRANSIT_FILTER_MODES: readonly FilterableTransitMode[] = [
  'mrt',
  'lrt',
  'krl',
  'tj',
  'mikrotrans',
] as const;

/** Core DKI Jakarta default framing */
export const JAKARTA_CENTER: Coord = [106.827, -6.208];
export const JAKARTA_INITIAL_ZOOM = 11.6;
export const JAKARTA_MIN_ZOOM = 10.2;
export const JAKARTA_MAX_ZOOM = 17.5;

/** Greater Jakarta clamp covering Kalideres, Tanjung Priok, Cakung, Harjamukti */
export const JAKARTA_MAX_BOUNDS: [[number, number], [number, number]] = [
  [106.64, -6.42],
  [107.04, -6.04],
];

/** Clean civic light vector styles with automatic fallback */
export const OPENFREEMAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
export const CARTO_POSITRON_STYLE_URL =
  'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';

export const MAP_STYLE_URLS = [OPENFREEMAP_STYLE_URL, CARTO_POSITRON_STYLE_URL] as const;

/** Source & layer IDs */
export const SOURCE_IDS = {
  lines: 'dipjkt-lines',
  mikroLoops: 'dipjkt-mikrotrans-loops',
  stops: 'dipjkt-stops',
  activeLegs: 'dipjkt-active-legs',
  activeMikro: 'dipjkt-active-mikrotrans',
  activeOjol: 'dipjkt-active-ojol-src',
  activeConnectors: 'dipjkt-active-connectors',
  activeTransfers: 'dipjkt-active-transfers',
} as const;

export const LAYER_IDS = {
  linesCasingRail: 'dipjkt-lines-casing-rail',
  linesCasingBrt: 'dipjkt-lines-casing-brt',
  linesCasingCrossFeeder: 'dipjkt-lines-casing-cross-feeder',
  linesRail: 'dipjkt-lines-rail',
  linesBrt: 'dipjkt-lines-brt',
  linesCrossFeeder: 'dipjkt-lines-cross-feeder',
  linesMikro: 'dipjkt-lines-mikrotrans',
  mikroArrows: 'dipjkt-mikrotrans-arrows',
  stopsRailInterchange: 'dipjkt-stops-rail-interchange',
  stopsBrt: 'dipjkt-stops-brt',
  stopsCrossFeeder: 'dipjkt-stops-cross-feeder',
  stopsMikro: 'dipjkt-stops-mikro',
  stopsLabelInterchange: 'dipjkt-stops-label-interchange',
  stopsLabelRailBrt: 'dipjkt-stops-label-rail-brt',
  stopsLabelLocal: 'dipjkt-stops-label-local',
  activeConnectors: 'dipjkt-active-connectors',
  activeHalo: 'dipjkt-active-halo',
  activeOjolCasing: 'dipjkt-active-ojol-casing',
  activeSolid: 'dipjkt-active-solid',
  activeMikro: 'dipjkt-active-mikrotrans',
  activeMikroArrows: 'dipjkt-active-mikrotrans-arrows',
  activeOjol: 'dipjkt-active-ojol',
  activeOjolFallback: 'dipjkt-active-ojol-fallback',
  activeOjolArrows: 'dipjkt-active-ojol-arrows',
  activeWalk: 'dipjkt-active-walk',
  activeTransfers: 'dipjkt-active-transfers',
} as const;

export const VISIBLE_STOP_LAYER_IDS = [
  LAYER_IDS.stopsRailInterchange,
  LAYER_IDS.stopsBrt,
  LAYER_IDS.stopsCrossFeeder,
  LAYER_IDS.stopsMikro,
] as const;

export const IMAGE_IDS = {
  mikroArrow: 'dipjkt-arrow-mikro',
  mikroArrowActive: 'dipjkt-arrow-mikro-active',
  ojolMotoArrow: 'dipjkt-arrow-ojol-moto',
  ojolCarArrow: 'dipjkt-arrow-ojol-car',
} as const;

/** Authoritative DipJKT linen-harbour + Jakarta civic-wayfinding palette (LRT violet #7c3aed) */
export const MODE_COLORS: Record<TransitMode, string> = {
  mrt: '#1d2530',
  lrt: '#7c3aed',
  krl: '#d13438',
  tj: '#0b63b6',
  mikrotrans: '#d97706',
  ojol_moto: '#15803d',
  ojol_car: '#0f766e',
  walk: '#525c68',
};

export const MODE_SHORT_LABELS: Record<FilterableTransitMode, string> = {
  mrt: 'MRT',
  lrt: 'LRT',
  krl: 'KRL',
  tj: 'TJ',
  mikrotrans: 'JakLingko',
};

export const PIN_COLORS = {
  origin: '#1d2530',
  destination: '#c83e37',
} as const;

const TIER_PRIORITY: Record<LineTier, number> = {
  rail: 5,
  brt: 4,
  cross: 3,
  feeder: 2,
  mikrotrans: 1,
};

/** Minimal self-contained GeoJSON types to avoid global namespace coupling */
export interface GeoLineString {
  type: 'LineString';
  coordinates: Coord[];
}

export interface GeoPoint {
  type: 'Point';
  coordinates: Coord;
}

export interface GeoFeature<G, P> {
  type: 'Feature';
  geometry: G;
  properties: P;
}

export interface GeoFeatureCollection<G, P> {
  type: 'FeatureCollection';
  features: GeoFeature<G, P>[];
}

export interface LineFeatureProps {
  id: string;
  lineId: string;
  code: string;
  name: string;
  mode: TransitMode;
  tier: LineTier;
  color: string;
  isLoop: boolean;
  oneWay: boolean;
  is24h: boolean;
}

export interface StopFeatureProps {
  id: string;
  name: string;
  mode: TransitMode;
  tier: LineTier;
  district: string;
  isInterchange: boolean;
  lineIds: string;
  color: string;
  hasMrt: boolean;
  hasLrt: boolean;
  hasKrl: boolean;
  hasBrt: boolean;
  hasTj: boolean;
  hasMikro: boolean;
}

export interface ActiveLegFeatureProps {
  id: string;
  mode: TransitMode;
  color: string;
  casingColor: string;
  lineCode: string;
  isRail: boolean;
  isBrt: boolean;
  isMikrotrans: boolean;
  isOjol: boolean;
  isWalk: boolean;
  isSnapped: boolean;
}

export interface ConnectorFeatureProps {
  id: string;
  color: string;
}

export interface TransferFeatureProps {
  id: string;
  name: string;
  mode: TransitMode;
  color: string;
  kind: 'transfer' | 'hail';
}

export function resolveLineTier(line: Pick<TransitLine, 'mode' | 'code' | 'tier'>): LineTier {
  if (line.tier) return line.tier;
  if (line.mode === 'mrt' || line.mode === 'lrt' || line.mode === 'krl') return 'rail';
  if (line.mode === 'mikrotrans') return 'mikrotrans';
  if (line.mode === 'tj') {
    const code = line.code.trim().toUpperCase();
    // Main BRT corridors are numeric (e.g. "1".."14"); letter-suffixed routes are cross/feeder
    if (/^\d{1,2}$/.test(code)) return 'brt';
    if (/^\d{1,2}[A-Z]$/.test(code)) return 'cross';
    return 'feeder';
  }
  return 'brt';
}

export function isValidCoord(c: unknown): c is Coord {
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

export function isFilterableMode(mode: TransitMode): mode is FilterableTransitMode {
  return (
    mode === 'mrt' ||
    mode === 'lrt' ||
    mode === 'krl' ||
    mode === 'tj' ||
    mode === 'mikrotrans'
  );
}

export function getLegDisplayColor(mode: TransitMode, customColor?: string): string {
  if (mode === 'ojol_moto') return customColor || MODE_COLORS.ojol_moto;
  if (mode === 'ojol_car') return customColor || MODE_COLORS.ojol_car;
  if (mode === 'walk') return MODE_COLORS.walk;
  if (mode === 'mikrotrans') return customColor || MODE_COLORS.mikrotrans;
  return customColor || MODE_COLORS[mode] || '#1d2530';
}

export function emptyFeatureCollection<G, P>(): GeoFeatureCollection<G, P> {
  return { type: 'FeatureCollection', features: [] };
}

/**
 * Builds the full transit lines FeatureCollection once per dataset.
 * Mode filtering is done on the GPU via `map.setFilter()` so toggling pills
 * over 200+ lines stays instantaneous without re-serializing GeoJSON.
 */
export function buildLinesGeoJson(
  lines: TransitLine[],
  enabledModes?: Set<FilterableTransitMode>,
): GeoFeatureCollection<GeoLineString, LineFeatureProps> {
  const features: GeoFeature<GeoLineString, LineFeatureProps>[] = [];

  for (const line of lines) {
    if (enabledModes && isFilterableMode(line.mode) && !enabledModes.has(line.mode)) continue;
    const tier = resolveLineTier(line);

    line.paths.forEach((rawPath, idx) => {
      const coords = rawPath.filter(isValidCoord);
      if (coords.length < 2) return;

      features.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: coords },
        properties: {
          id: `${line.id}-${idx}`,
          lineId: line.id,
          code: line.code,
          name: line.name,
          mode: line.mode,
          tier,
          color: line.color || MODE_COLORS[line.mode],
          isLoop: Boolean(line.isLoop),
          oneWay: Boolean(line.oneWay),
          is24h: Boolean(line.operatingHours?.is24h),
        },
      });
    });
  }

  return { type: 'FeatureCollection', features };
}

/**
 * Builds directional Mikrotrans loop/corridor geometry once per dataset.
 */
export function buildMikrotransLoopsGeoJson(
  lines: TransitLine[],
  enabledModes?: Set<FilterableTransitMode>,
): GeoFeatureCollection<GeoLineString, LineFeatureProps> {
  if (enabledModes && !enabledModes.has('mikrotrans')) {
    return emptyFeatureCollection();
  }

  const features: GeoFeature<GeoLineString, LineFeatureProps>[] = [];

  for (const line of lines) {
    if (line.mode !== 'mikrotrans') continue;
    if (!line.isLoop && !line.oneWay) continue;

    line.paths.forEach((rawPath, idx) => {
      const coords = rawPath.filter(isValidCoord);
      if (coords.length < 2) return;

      features.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: coords },
        properties: {
          id: `${line.id}-loop-${idx}`,
          lineId: line.id,
          code: line.code,
          name: line.name,
          mode: line.mode,
          tier: 'mikrotrans',
          color: line.color || MODE_COLORS.mikrotrans,
          isLoop: Boolean(line.isLoop),
          oneWay: Boolean(line.oneWay),
          is24h: Boolean(line.operatingHours?.is24h),
        },
      });
    });
  }

  return { type: 'FeatureCollection', features };
}

/**
 * Builds the full stops FeatureCollection once per dataset, assigning each stop
 * the highest-priority tier among lines serving it (`rail > brt > cross > feeder > mikrotrans`)
 * plus boolean mode flags for fast GPU filtering.
 */
export function buildStopsGeoJson(
  stops: Stop[],
  lines: TransitLine[],
  enabledModes?: Set<FilterableTransitMode>,
): GeoFeatureCollection<GeoPoint, StopFeatureProps> {
  const lineMetaById = new Map<string, { mode: TransitMode; tier: LineTier }>();
  for (const line of lines) {
    lineMetaById.set(line.id, { mode: line.mode, tier: resolveLineTier(line) });
  }

  const features: GeoFeature<GeoPoint, StopFeatureProps>[] = [];

  for (const stop of stops) {
    if (!isValidCoord(stop.coord)) continue;

    let hasMrt = stop.mode === 'mrt';
    let hasLrt = stop.mode === 'lrt';
    let hasKrl = stop.mode === 'krl';
    let hasBrt = false;
    let hasTj = stop.mode === 'tj';
    let hasMikro = stop.mode === 'mikrotrans';
    let bestTier: LineTier = resolveLineTier({ mode: stop.mode, code: '' });

    for (const id of stop.lineIds) {
      const meta = lineMetaById.get(id);
      if (!meta) continue;
      if (meta.mode === 'mrt') hasMrt = true;
      else if (meta.mode === 'lrt') hasLrt = true;
      else if (meta.mode === 'krl') hasKrl = true;
      else if (meta.mode === 'tj') {
        hasTj = true;
        if (meta.tier === 'brt') hasBrt = true;
      } else if (meta.mode === 'mikrotrans') hasMikro = true;
      if (TIER_PRIORITY[meta.tier] > TIER_PRIORITY[bestTier]) {
        bestTier = meta.tier;
      }
    }

    if (enabledModes) {
      const anyVisible =
        (hasMrt && enabledModes.has('mrt')) ||
        (hasLrt && enabledModes.has('lrt')) ||
        (hasKrl && enabledModes.has('krl')) ||
        (hasTj && enabledModes.has('tj')) ||
        (hasMikro && enabledModes.has('mikrotrans'));
      if (!anyVisible) continue;
    }

    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: stop.coord },
      properties: {
        id: stop.id,
        name: stop.name,
        mode: stop.mode,
        tier: bestTier,
        district: stop.district,
        isInterchange: Boolean(stop.isInterchange),
        lineIds: stop.lineIds.join(','),
        color: MODE_COLORS[stop.mode] || '#1d2530',
        hasMrt,
        hasLrt,
        hasKrl,
        hasBrt,
        hasTj,
        hasMikro,
      },
    });
  }

  return { type: 'FeatureCollection', features };
}

export function buildActiveRouteGeoJson(
  route: RouteOption | null,
  snappedLegs?: Record<string, RoadSnapResult>,
): {
  legs: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
  mikroLegs: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
  ojolLegs: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
  connectors: GeoFeatureCollection<GeoLineString, ConnectorFeatureProps>;
  transfers: GeoFeatureCollection<GeoPoint, TransferFeatureProps>;
  coords: Coord[];
} {
  if (!route) {
    return {
      legs: emptyFeatureCollection(),
      mikroLegs: emptyFeatureCollection(),
      ojolLegs: emptyFeatureCollection(),
      connectors: emptyFeatureCollection(),
      transfers: emptyFeatureCollection(),
      coords: [],
    };
  }

  const legFeatures: GeoFeature<GeoLineString, ActiveLegFeatureProps>[] = [];
  const mikroFeatures: GeoFeature<GeoLineString, ActiveLegFeatureProps>[] = [];
  const ojolFeatures: GeoFeature<GeoLineString, ActiveLegFeatureProps>[] = [];
  const connectorFeatures: GeoFeature<GeoLineString, ConnectorFeatureProps>[] = [];
  const transferFeatures: GeoFeature<GeoPoint, TransferFeatureProps>[] = [];
  const allCoords: Coord[] = [];

  route.legs.forEach((leg, idx) => {
    const legKey = leg.id || `leg-${idx}`;
    const snap = snappedLegs?.[legKey];
    const isRail = leg.mode === 'mrt' || leg.mode === 'lrt' || leg.mode === 'krl';
    const isBrt = leg.mode === 'tj';
    const isMikrotrans = leg.mode === 'mikrotrans';
    const isOjol = leg.mode === 'ojol_moto' || leg.mode === 'ojol_car';
    const isWalk = leg.mode === 'walk';

    const rawCoords = leg.geometry.filter(isValidCoord);
    const coords =
      snap?.snapped && snap.coords.length >= 2 ? snap.coords.filter(isValidCoord) : rawCoords;
    if (coords.length === 0) return;

    allCoords.push(...coords);

    const color = getLegDisplayColor(leg.mode, leg.color);
    const casingColor =
      leg.mode === 'ojol_moto'
        ? '#0f5a2c'
        : leg.mode === 'ojol_car'
          ? '#0b4f49'
          : '#1d2530';
    const isSnapped = Boolean(snap?.snapped && (isOjol || isWalk));

    if (coords.length >= 2) {
      const feature: GeoFeature<GeoLineString, ActiveLegFeatureProps> = {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: coords },
        properties: {
          id: legKey,
          mode: leg.mode,
          color,
          casingColor,
          lineCode: leg.lineCode || '',
          isRail,
          isBrt,
          isMikrotrans,
          isOjol,
          isWalk,
          isSnapped,
        },
      };
      legFeatures.push(feature);

      if (isMikrotrans) {
        mikroFeatures.push(feature);
      }
      if (isOjol && isSnapped) {
        ojolFeatures.push(feature);
      }
    }

    if (snap?.startConnector && snap.startConnector.every(isValidCoord)) {
      connectorFeatures.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: snap.startConnector },
        properties: { id: `${legKey}-conn-start`, color: MODE_COLORS.walk },
      });
    }
    if (snap?.endConnector && snap.endConnector.every(isValidCoord)) {
      connectorFeatures.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: snap.endConnector },
        properties: { id: `${legKey}-conn-end`, color: MODE_COLORS.walk },
      });
    }

    // Mark leg transitions using the original station/pin anchor so transfer dots align cleanly
    if (idx > 0) {
      const transferPoint = rawCoords[0] ?? coords[0];
      transferFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: transferPoint },
        properties: {
          id: `transfer-${idx}`,
          name: leg.fromName,
          mode: leg.mode,
          color,
          kind: leg.isHailAnywhere || isMikrotrans ? 'hail' : 'transfer',
        },
      });
    }
  });

  return {
    legs: { type: 'FeatureCollection', features: legFeatures },
    mikroLegs: { type: 'FeatureCollection', features: mikroFeatures },
    ojolLegs: { type: 'FeatureCollection', features: ojolFeatures },
    connectors: { type: 'FeatureCollection', features: connectorFeatures },
    transfers: { type: 'FeatureCollection', features: transferFeatures },
    coords: allCoords,
  };
}

export function computeBounds(coords: Coord[]): [[number, number], [number, number]] | null {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;

  let count = 0;
  for (const c of coords) {
    if (!isValidCoord(c)) continue;
    count += 1;
    if (c[0] < minLng) minLng = c[0];
    if (c[0] > maxLng) maxLng = c[0];
    if (c[1] < minLat) minLat = c[1];
    if (c[1] > maxLat) maxLat = c[1];
  }

  if (count === 0) return null;
  return [
    [minLng, minLat],
    [maxLng, maxLat],
  ];
}

/**
 * Generates a crisp directional chevron arrow image pointing east (+X)
 * for MapLibre `symbol-placement: 'line'` along one-way Mikrotrans loops.
 */
export function createArrowImageData(
  fillColor: string,
  haloColor: string,
  size = 28,
): ImageData | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, size, size);
  const cx = size * 0.5;
  const cy = size * 0.5;
  const halfH = size * 0.28;
  const backX = cx - size * 0.22;
  const tipX = cx + size * 0.24;

  ctx.beginPath();
  ctx.moveTo(backX, cy - halfH);
  ctx.lineTo(tipX, cy);
  ctx.lineTo(backX, cy + halfH);
  ctx.strokeStyle = haloColor;
  ctx.lineWidth = 6.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(backX, cy - halfH);
  ctx.lineTo(tipX, cy);
  ctx.lineTo(backX, cy + halfH);
  ctx.strokeStyle = fillColor;
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  return ctx.getImageData(0, 0, size, size);
}

/**
 * Generates a delicate white forward chevron with subtle colored outline
 * for solid road-snapped GoRide/GrabBike & GoCar/GrabCar route legs.
 */
export function createRoadArrowImageData(edgeColor: string, size = 24): ImageData | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, size, size);
  const cx = size * 0.5;
  const cy = size * 0.5;
  const halfH = size * 0.24;
  const backX = cx - size * 0.16;
  const tipX = cx + size * 0.18;

  ctx.beginPath();
  ctx.moveTo(backX, cy - halfH);
  ctx.lineTo(tipX, cy);
  ctx.lineTo(backX, cy + halfH);
  ctx.strokeStyle = edgeColor;
  ctx.lineWidth = 4.6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(backX, cy - halfH);
  ctx.lineTo(tipX, cy);
  ctx.lineTo(backX, cy + halfH);
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 2.4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  return ctx.getImageData(0, 0, size, size);
}

/**
 * Detects a font stack that already exists in the active basemap style so
 * OpenFreeMap Positron (Noto Sans) and Carto Positron (Open Sans) both render
 * crisp station labels without glyph 404 failures.
 */
export function pickBasemapFont(map: MapLibreMap): string[] {
  const layers = map.getStyle()?.layers ?? [];
  for (const layer of layers) {
    if (layer.type !== 'symbol') continue;
    const layout = layer.layout as Record<string, unknown> | undefined;
    const font = layout?.['text-font'];
    if (Array.isArray(font) && font.every((f) => typeof f === 'string') && font.length > 0) {
      return font as string[];
    }
  }
  return ['Open Sans Regular', 'Noto Sans Regular'];
}

export function ensureArrowImages(map: MapLibreMap): void {
  if (!map.hasImage(IMAGE_IDS.mikroArrow)) {
    const img = createArrowImageData('#9A4D00', 'rgba(255,255,255,0.96)', 28);
    if (img) map.addImage(IMAGE_IDS.mikroArrow, img, { pixelRatio: 2 });
  }
  if (!map.hasImage(IMAGE_IDS.mikroArrowActive)) {
    const img = createArrowImageData('#7C2D12', 'rgba(255,255,255,1)', 30);
    if (img) map.addImage(IMAGE_IDS.mikroArrowActive, img, { pixelRatio: 2 });
  }
  if (!map.hasImage(IMAGE_IDS.ojolMotoArrow)) {
    const img = createRoadArrowImageData('rgba(15, 90, 44, 0.55)', 24);
    if (img) map.addImage(IMAGE_IDS.ojolMotoArrow, img, { pixelRatio: 2 });
  }
  if (!map.hasImage(IMAGE_IDS.ojolCarArrow)) {
    const img = createRoadArrowImageData('rgba(11, 79, 73, 0.55)', 24);
    if (img) map.addImage(IMAGE_IDS.ojolCarArrow, img, { pixelRatio: 2 });
  }
}

function buildLineModeFilter(enabledModes: Set<FilterableTransitMode>): ExpressionSpecification {
  const arr = [...enabledModes];
  if (arr.length === 0) {
    return ['==', ['get', 'mode'], '__none__'];
  }
  return ['in', ['get', 'mode'], ['literal', arr]];
}

const MAJOR_HUB_EXPR: ExpressionSpecification = [
  'all',
  ['==', ['get', 'isInterchange'], true],
  [
    'any',
    ['==', ['get', 'hasMrt'], true],
    ['==', ['get', 'hasLrt'], true],
    ['==', ['get', 'hasKrl'], true],
    ['==', ['get', 'hasBrt'], true],
  ],
];

function buildStopModeFilter(enabledModes: Set<FilterableTransitMode>): ExpressionSpecification {
  const clauses: ExpressionSpecification[] = [];
  if (enabledModes.has('mrt')) clauses.push(['==', ['get', 'hasMrt'], true]);
  if (enabledModes.has('lrt')) clauses.push(['==', ['get', 'hasLrt'], true]);
  if (enabledModes.has('krl')) clauses.push(['==', ['get', 'hasKrl'], true]);
  if (enabledModes.has('tj')) clauses.push(['==', ['get', 'hasTj'], true]);
  if (enabledModes.has('mikrotrans')) clauses.push(['==', ['get', 'hasMikro'], true]);

  if (clauses.length === 0) return ['==', ['get', 'id'], '__none__'];
  if (clauses.length === 1) return clauses[0];
  return ['any', ...clauses] as ExpressionSpecification;
}

const HIGH_PRECISION_LINE_SOURCE_OPTS = {
  tolerance: 0.05,
  buffer: 128,
} as const;

function upsertSourceData(
  map: MapLibreMap,
  id: string,
  data: unknown,
  opts?: { tolerance?: number; buffer?: number },
): void {
  const existing = map.getSource(id) as GeoJSONSource | undefined;
  if (existing) {
    existing.setData(data as Parameters<GeoJSONSource['setData']>[0]);
  } else {
    map.addSource(id, {
      type: 'geojson',
      data: data as Parameters<GeoJSONSource['setData']>[0],
      ...(opts?.tolerance !== undefined ? { tolerance: opts.tolerance } : {}),
      ...(opts?.buffer !== undefined ? { buffer: opts.buffer } : {}),
    });
  }
}

/** Updates only the lightweight active-route sources without touching 200+ network lines */
export function syncActiveRouteSources(
  map: MapLibreMap,
  activeRouteGeo: ReturnType<typeof buildActiveRouteGeoJson>,
): void {
  upsertSourceData(map, SOURCE_IDS.activeLegs, activeRouteGeo.legs, HIGH_PRECISION_LINE_SOURCE_OPTS);
  upsertSourceData(
    map,
    SOURCE_IDS.activeMikro,
    activeRouteGeo.mikroLegs,
    HIGH_PRECISION_LINE_SOURCE_OPTS,
  );
  upsertSourceData(map, SOURCE_IDS.activeOjol, activeRouteGeo.ojolLegs, HIGH_PRECISION_LINE_SOURCE_OPTS);
  upsertSourceData(map, SOURCE_IDS.activeConnectors, activeRouteGeo.connectors);
  upsertSourceData(map, SOURCE_IDS.activeTransfers, activeRouteGeo.transfers);
}

/** Updates only the full network sources when `lines`/`stops` datasets change */
export function syncNetworkSources(
  map: MapLibreMap,
  options: {
    linesData: GeoFeatureCollection<GeoLineString, LineFeatureProps>;
    mikroLoopsData: GeoFeatureCollection<GeoLineString, LineFeatureProps>;
    stopsData: GeoFeatureCollection<GeoPoint, StopFeatureProps>;
  },
): void {
  upsertSourceData(map, SOURCE_IDS.lines, options.linesData, HIGH_PRECISION_LINE_SOURCE_OPTS);
  upsertSourceData(
    map,
    SOURCE_IDS.mikroLoops,
    options.mikroLoopsData,
    HIGH_PRECISION_LINE_SOURCE_OPTS,
  );
  upsertSourceData(map, SOURCE_IDS.stops, options.stopsData);
}

/**
 * Installs all base & active-route layers once per style load.
 * Subsequent filter/route updates run via `applyNetworkFiltersAndOpacity`
 * and `syncActiveRouteSources` with zero large GeoJSON re-uploads.
 */
export function ensureTransitLayers(
  map: MapLibreMap,
  options: {
    linesData: GeoFeatureCollection<GeoLineString, LineFeatureProps>;
    mikroLoopsData: GeoFeatureCollection<GeoLineString, LineFeatureProps>;
    stopsData: GeoFeatureCollection<GeoPoint, StopFeatureProps>;
    activeLegsData: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
    activeMikroData: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
    activeOjolData: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
    activeConnectorsData: GeoFeatureCollection<GeoLineString, ConnectorFeatureProps>;
    activeTransfersData: GeoFeatureCollection<GeoPoint, TransferFeatureProps>;
    enabledModes: Set<FilterableTransitMode>;
    hasActiveRoute: boolean;
  },
): void {
  ensureArrowImages(map);
  syncNetworkSources(map, options);
  upsertSourceData(
    map,
    SOURCE_IDS.activeLegs,
    options.activeLegsData,
    HIGH_PRECISION_LINE_SOURCE_OPTS,
  );
  upsertSourceData(
    map,
    SOURCE_IDS.activeMikro,
    options.activeMikroData,
    HIGH_PRECISION_LINE_SOURCE_OPTS,
  );
  upsertSourceData(
    map,
    SOURCE_IDS.activeOjol,
    options.activeOjolData,
    HIGH_PRECISION_LINE_SOURCE_OPTS,
  );
  upsertSourceData(map, SOURCE_IDS.activeConnectors, options.activeConnectorsData);
  upsertSourceData(map, SOURCE_IDS.activeTransfers, options.activeTransfersData);

  const textFont = pickBasemapFont(map);

  const layers: LayerSpecification[] = [
    // Subtle casings underneath network corridors (tiered so zoomed-out overview stays clean)
    {
      id: LAYER_IDS.linesCasingCrossFeeder,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['in', ['get', 'tier'], ['literal', ['cross', 'feeder']]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#FFFFFF',
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 12.2, 0, 13.0, 0.48],
        'line-width': ['interpolate', ['linear'], ['zoom'], 12, 2.8, 14, 4.6, 16, 6.2],
      },
    },
    {
      id: LAYER_IDS.linesCasingBrt,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['==', ['get', 'tier'], 'brt'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#FFFFFF',
        'line-opacity': 0.78,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.2, 12.5, 5.2, 15.5, 7.2],
      },
    },
    {
      id: LAYER_IDS.linesCasingRail,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['==', ['get', 'tier'], 'rail'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#FFFFFF',
        'line-opacity': 0.84,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4.2, 12.5, 6.2, 15.5, 8.6],
      },
    },
    // TransJakarta cross-corridors & inner-city feeders — fade in gently at zoom >= 12.3
    {
      id: LAYER_IDS.linesCrossFeeder,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['in', ['get', 'tier'], ['literal', ['cross', 'feeder']]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 11.9, 0, 12.4, 0.42, 13.2, 0.72, 14.5, 0.82],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.1, 12.5, 2.0, 15.5, 3.4],
      },
    },
    // TransJakarta main 14 BRT corridors — always crisp at city overview
    {
      id: LAYER_IDS.linesBrt,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['==', ['get', 'tier'], 'brt'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': 0.88,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.8, 12.5, 3.1, 15.5, 4.6],
      },
    },
    // Rail (MRT / LRT / KRL) — thickest solid civic backbone, always visible
    {
      id: LAYER_IDS.linesRail,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['==', ['get', 'tier'], 'rail'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': 0.94,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2.4, 12.5, 3.8, 15.5, 5.4],
      },
    },
    // Mikrotrans (JakLingko) — hidden at wide overview to prevent spaghetti, fades in >= 12.6
    {
      id: LAYER_IDS.linesMikro,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['==', ['get', 'tier'], 'mikrotrans'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 12.5, 0, 12.9, 0.55, 13.6, 0.86],
        'line-dasharray': [1.8, 2.2],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.2, 12.8, 2.1, 15.5, 3.5],
      },
    },
    // Directional arrows along Mikrotrans one-way loops / corridors
    {
      id: LAYER_IDS.mikroArrows,
      type: 'symbol',
      source: SOURCE_IDS.mikroLoops,
      minzoom: 12.6,
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 12.6, 108, 14, 74, 16, 52],
        'icon-image': IMAGE_IDS.mikroArrow,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 12.6, 0.72, 14.5, 0.92, 16, 1.06],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'icon-rotation-alignment': 'map',
        'icon-keep-upright': false,
      },
      paint: {
        'icon-opacity': ['interpolate', ['linear'], ['zoom'], 12.6, 0, 13.1, 0.75, 13.8, 0.94],
      },
    },
    // Zoom-tiered stop circles (prevents dot smudges across thousands of GTFS stops)
    {
      id: LAYER_IDS.stopsMikro,
      type: 'circle',
      source: SOURCE_IDS.stops,
      minzoom: 13.7,
      filter: ['all', ['==', ['get', 'tier'], 'mikrotrans'], ['!', MAJOR_HUB_EXPR]],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 13.7, 2.0, 15.5, 3.8],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': 1.5,
        'circle-opacity': ['interpolate', ['linear'], ['zoom'], 13.7, 0, 14.1, 0.94],
        'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 13.7, 0, 14.1, 0.94],
      },
    },
    {
      id: LAYER_IDS.stopsCrossFeeder,
      type: 'circle',
      source: SOURCE_IDS.stops,
      minzoom: 13.0,
      filter: [
        'all',
        ['in', ['get', 'tier'], ['literal', ['cross', 'feeder']]],
        ['!', MAJOR_HUB_EXPR],
      ],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 13.0, 2.2, 15.5, 4.2],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': 1.6,
        'circle-opacity': ['interpolate', ['linear'], ['zoom'], 13.0, 0, 13.4, 0.95],
        'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 13.0, 0, 13.4, 0.95],
      },
    },
    {
      id: LAYER_IDS.stopsBrt,
      type: 'circle',
      source: SOURCE_IDS.stops,
      minzoom: 12.2,
      filter: ['all', ['==', ['get', 'tier'], 'brt'], ['!', MAJOR_HUB_EXPR]],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 12.2, 2.3, 14, 3.6, 16, 5.0],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': 1.7,
        'circle-opacity': ['interpolate', ['linear'], ['zoom'], 12.2, 0, 12.6, 0.96],
        'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 12.2, 0, 12.6, 0.96],
      },
    },
    {
      id: LAYER_IDS.stopsRailInterchange,
      type: 'circle',
      source: SOURCE_IDS.stops,
      minzoom: 10.8,
      filter: ['any', MAJOR_HUB_EXPR, ['==', ['get', 'tier'], 'rail']],
      paint: {
        'circle-radius': [
          'interpolate',
          ['linear'],
          ['zoom'],
          10.8,
          ['case', MAJOR_HUB_EXPR, 3.6, 2.3],
          12.8,
          ['case', MAJOR_HUB_EXPR, 5.2, 3.7],
          15.5,
          ['case', MAJOR_HUB_EXPR, 7.0, 5.3],
        ],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': ['case', MAJOR_HUB_EXPR, '#1d2530', ['get', 'color']],
        'circle-stroke-width': ['case', MAJOR_HUB_EXPR, 2.2, 1.8],
        'circle-opacity': 0.98,
        'circle-stroke-opacity': 0.98,
      },
    },
    // Zoom-tiered clean station labels (split layers so zero illegal ['zoom'] in filter)
    {
      id: LAYER_IDS.stopsLabelInterchange,
      type: 'symbol',
      source: SOURCE_IDS.stops,
      minzoom: 11.7,
      filter: MAJOR_HUB_EXPR,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': textFont,
        'text-size': 11.5,
        'text-offset': [0, 0.95],
        'text-anchor': 'top',
        'text-max-width': 9,
        'text-optional': true,
      },
      paint: {
        'text-color': '#1d2530',
        'text-opacity': 0.94,
        'text-halo-color': 'rgba(255,255,255,0.96)',
        'text-halo-width': 1.6,
        'text-halo-blur': 0.2,
      },
    },
    {
      id: LAYER_IDS.stopsLabelRailBrt,
      type: 'symbol',
      source: SOURCE_IDS.stops,
      minzoom: 13.1,
      filter: [
        'all',
        ['!', MAJOR_HUB_EXPR],
        ['in', ['get', 'tier'], ['literal', ['rail', 'brt']]],
      ],
      layout: {
        'text-field': ['get', 'name'],
        'text-font': textFont,
        'text-size': 10.5,
        'text-offset': [0, 0.95],
        'text-anchor': 'top',
        'text-max-width': 9,
        'text-optional': true,
      },
      paint: {
        'text-color': '#1d2530',
        'text-opacity': 0.92,
        'text-halo-color': 'rgba(255,255,255,0.96)',
        'text-halo-width': 1.5,
        'text-halo-blur': 0.2,
      },
    },
    {
      id: LAYER_IDS.stopsLabelLocal,
      type: 'symbol',
      source: SOURCE_IDS.stops,
      minzoom: 14.2,
      filter: [
        'all',
        ['!', MAJOR_HUB_EXPR],
        ['in', ['get', 'tier'], ['literal', ['cross', 'feeder', 'mikrotrans']]],
      ],
      layout: {
        'text-field': ['get', 'name'],
        'text-font': textFont,
        'text-size': 10,
        'text-offset': [0, 0.9],
        'text-anchor': 'top',
        'text-max-width': 9,
        'text-optional': true,
      },
      paint: {
        'text-color': '#3f4752',
        'text-opacity': 0.9,
        'text-halo-color': 'rgba(255,255,255,0.96)',
        'text-halo-width': 1.4,
        'text-halo-blur': 0.2,
      },
    },
    // Subtle dotted doorstep connectors when user pin is >20m off the snapped street
    {
      id: LAYER_IDS.activeConnectors,
      type: 'line',
      source: SOURCE_IDS.activeConnectors,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': 0.72,
        'line-dasharray': [0.3, 1.5],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2.2, 13, 3.0, 16, 3.8],
      },
    },
    // Active route crisp white outer halo (dual-stroke civic legibility; zero neon blur)
    {
      id: LAYER_IDS.activeHalo,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#FFFFFF',
        'line-opacity': 0.98,
        'line-width': [
          'interpolate',
          ['linear'],
          ['zoom'],
          10,
          ['case', ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]], 8.4, 7.6],
          13,
          ['case', ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]], 11.2, 9.8],
          16,
          ['case', ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]], 13.6, 11.8],
        ],
      },
    },
    // Subtle dark-tinted inner border casing on snapped Ojol roads for Google-Maps-grade depth
    {
      id: LAYER_IDS.activeOjolCasing,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['all', ['==', ['get', 'isOjol'], true], ['==', ['get', 'isSnapped'], true]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'casingColor'],
        'line-opacity': 0.9,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 5.4, 13, 7.2, 16, 8.8],
      },
    },
    // Active route solid Rail & BRT legs (always visible at any zoom)
    {
      id: LAYER_IDS.activeSolid,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4.6, 13, 6.4, 16, 8.0],
      },
    },
    // Active route Mikrotrans dashed orange leg (always boldly drawn at any zoom!)
    {
      id: LAYER_IDS.activeMikro,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['==', ['get', 'isMikrotrans'], true],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-dasharray': [1.8, 2.0],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.8, 13, 5.0, 16, 6.2],
      },
    },
    // Active route Mikrotrans directional arrows
    {
      id: LAYER_IDS.activeMikroArrows,
      type: 'symbol',
      source: SOURCE_IDS.activeMikro,
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 11, 56, 14, 42],
        'icon-image': IMAGE_IDS.mikroArrowActive,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.9, 14, 1.12],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'icon-rotation-alignment': 'map',
        'icon-keep-upright': false,
      },
    },
    // Active route road-snapped Ojol (solid vivid green/teal ribbon inside dual casing)
    {
      id: LAYER_IDS.activeOjol,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['all', ['==', ['get', 'isOjol'], true], ['==', ['get', 'isSnapped'], true]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.8, 13, 5.2, 16, 6.6],
      },
    },
    // Active route unsnapped offline Ojol fallback (dashed so honest vs real street path)
    {
      id: LAYER_IDS.activeOjolFallback,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['all', ['==', ['get', 'isOjol'], true], ['!=', ['get', 'isSnapped'], true]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-dasharray': [1.4, 2.0],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.4, 13, 4.6, 16, 5.8],
      },
    },
    // Subtle directional white chevrons along snapped road-following Ojol legs
    {
      id: LAYER_IDS.activeOjolArrows,
      type: 'symbol',
      source: SOURCE_IDS.activeOjol,
      minzoom: 11.4,
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 11.4, 78, 14, 58, 16, 46],
        'icon-image': [
          'case',
          ['==', ['get', 'mode'], 'ojol_car'],
          IMAGE_IDS.ojolCarArrow,
          IMAGE_IDS.ojolMotoArrow,
        ],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 11.4, 0.72, 14, 0.88, 16, 1.0],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'icon-rotation-alignment': 'map',
        'icon-keep-upright': false,
      },
    },
    // Active route Walking rounded-bead dotted slate path inside white halo
    {
      id: LAYER_IDS.activeWalk,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['==', ['get', 'isWalk'], true],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-dasharray': [0.15, 1.55],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.2, 13, 4.4, 16, 5.4],
      },
    },
    // Active transfer / boarding / hail-along-curb dots
    {
      id: LAYER_IDS.activeTransfers,
      type: 'circle',
      source: SOURCE_IDS.activeTransfers,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 5.2, 13, 6.8, 16, 8.2],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'hail'], '#d97706', '#1d2530'],
        'circle-stroke-width': 2.8,
      },
    },
  ];

  for (const layer of layers) {
    if (!map.getLayer(layer.id)) {
      map.addLayer(layer);
    }
  }

  applyNetworkFiltersAndOpacity(map, {
    enabledModes: options.enabledModes,
    hasActiveRoute: options.hasActiveRoute,
  });
}

/**
 * Applies fast GPU-side mode filters, solo-mode overrides, zoom-aware fades,
 * and active-route dimming without rebuilding GeoJSON sources.
 */
export function applyNetworkFiltersAndOpacity(
  map: MapLibreMap,
  options: {
    enabledModes: Set<FilterableTransitMode>;
    hasActiveRoute: boolean;
  },
): void {
  const { enabledModes, hasActiveRoute } = options;
  const lineModeFilter = buildLineModeFilter(enabledModes);
  const stopModeFilter = buildStopModeFilter(enabledModes);

  const tjSolo = enabledModes.size === 1 && enabledModes.has('tj');
  const mikroSolo = enabledModes.size === 1 && enabledModes.has('mikrotrans');
  const mikroEnabled = enabledModes.has('mikrotrans');

  const setFilterSafe = (id: string, filter: ExpressionSpecification) => {
    if (map.getLayer(id)) map.setFilter(id, filter);
  };

  setFilterSafe(LAYER_IDS.linesCasingRail, ['all', ['==', ['get', 'tier'], 'rail'], lineModeFilter]);
  setFilterSafe(LAYER_IDS.linesRail, ['all', ['==', ['get', 'tier'], 'rail'], lineModeFilter]);
  setFilterSafe(LAYER_IDS.linesCasingBrt, ['all', ['==', ['get', 'tier'], 'brt'], lineModeFilter]);
  setFilterSafe(LAYER_IDS.linesBrt, ['all', ['==', ['get', 'tier'], 'brt'], lineModeFilter]);
  setFilterSafe(LAYER_IDS.linesCasingCrossFeeder, [
    'all',
    ['in', ['get', 'tier'], ['literal', ['cross', 'feeder']]],
    lineModeFilter,
  ]);
  setFilterSafe(LAYER_IDS.linesCrossFeeder, [
    'all',
    ['in', ['get', 'tier'], ['literal', ['cross', 'feeder']]],
    lineModeFilter,
  ]);
  setFilterSafe(LAYER_IDS.linesMikro, [
    'all',
    ['==', ['get', 'tier'], 'mikrotrans'],
    lineModeFilter,
  ]);

  if (map.getLayer(LAYER_IDS.mikroArrows)) {
    map.setLayoutProperty(LAYER_IDS.mikroArrows, 'visibility', mikroEnabled ? 'visible' : 'none');
    map.setLayerZoomRange(LAYER_IDS.mikroArrows, mikroSolo ? 11.5 : 12.6, 24);
  }

  setFilterSafe(LAYER_IDS.stopsRailInterchange, [
    'all',
    ['any', MAJOR_HUB_EXPR, ['==', ['get', 'tier'], 'rail']],
    stopModeFilter,
  ]);
  setFilterSafe(LAYER_IDS.stopsBrt, [
    'all',
    ['==', ['get', 'tier'], 'brt'],
    ['!', MAJOR_HUB_EXPR],
    stopModeFilter,
  ]);
  setFilterSafe(LAYER_IDS.stopsCrossFeeder, [
    'all',
    ['in', ['get', 'tier'], ['literal', ['cross', 'feeder']]],
    ['!', MAJOR_HUB_EXPR],
    stopModeFilter,
  ]);
  setFilterSafe(LAYER_IDS.stopsMikro, [
    'all',
    ['==', ['get', 'tier'], 'mikrotrans'],
    ['!', MAJOR_HUB_EXPR],
    stopModeFilter,
  ]);
  setFilterSafe(LAYER_IDS.stopsLabelInterchange, ['all', MAJOR_HUB_EXPR, stopModeFilter]);
  setFilterSafe(LAYER_IDS.stopsLabelRailBrt, [
    'all',
    ['!', MAJOR_HUB_EXPR],
    ['in', ['get', 'tier'], ['literal', ['rail', 'brt']]],
    stopModeFilter,
  ]);
  setFilterSafe(LAYER_IDS.stopsLabelLocal, [
    'all',
    ['!', MAJOR_HUB_EXPR],
    ['in', ['get', 'tier'], ['literal', ['cross', 'feeder', 'mikrotrans']]],
    stopModeFilter,
  ]);

  const setLineOp = (id: string, val: DataDrivenPropertyValueSpecification<number>) => {
    if (map.getLayer(id)) {
      map.setPaintProperty(id, 'line-opacity', val);
    }
  };

  setLineOp(LAYER_IDS.linesCasingRail, hasActiveRoute ? 0.14 : 0.84);
  setLineOp(LAYER_IDS.linesRail, hasActiveRoute ? 0.18 : 0.94);
  setLineOp(LAYER_IDS.linesCasingBrt, hasActiveRoute ? 0.12 : 0.78);
  setLineOp(LAYER_IDS.linesBrt, hasActiveRoute ? 0.15 : 0.88);

  setLineOp(
    LAYER_IDS.linesCasingCrossFeeder,
    hasActiveRoute
      ? 0.04
      : tjSolo
        ? ['interpolate', ['linear'], ['zoom'], 10, 0.35, 13, 0.58]
        : ['interpolate', ['linear'], ['zoom'], 12.2, 0, 13.0, 0.48],
  );
  setLineOp(
    LAYER_IDS.linesCrossFeeder,
    hasActiveRoute
      ? 0.06
      : tjSolo
        ? ['interpolate', ['linear'], ['zoom'], 10, 0.58, 12.3, 0.74, 13.8, 0.84]
        : ['interpolate', ['linear'], ['zoom'], 11.9, 0, 12.4, 0.42, 13.2, 0.72, 14.5, 0.82],
  );
  setLineOp(
    LAYER_IDS.linesMikro,
    hasActiveRoute
      ? 0.05
      : mikroSolo
        ? ['interpolate', ['linear'], ['zoom'], 10, 0.62, 12.6, 0.82, 14, 0.92]
        : ['interpolate', ['linear'], ['zoom'], 12.5, 0, 12.9, 0.55, 13.6, 0.86],
  );

  if (map.getLayer(LAYER_IDS.mikroArrows)) {
    const iconOp: DataDrivenPropertyValueSpecification<number> = hasActiveRoute
      ? 0.05
      : mikroSolo
        ? ['interpolate', ['linear'], ['zoom'], 11.5, 0.65, 13.2, 0.94]
        : ['interpolate', ['linear'], ['zoom'], 12.6, 0, 13.1, 0.75, 13.8, 0.94];
    map.setPaintProperty(LAYER_IDS.mikroArrows, 'icon-opacity', iconOp);
  }

  const setCircleOp = (id: string, val: DataDrivenPropertyValueSpecification<number>) => {
    if (map.getLayer(id)) {
      map.setPaintProperty(id, 'circle-opacity', val);
      map.setPaintProperty(id, 'circle-stroke-opacity', val);
    }
  };

  setCircleOp(LAYER_IDS.stopsRailInterchange, hasActiveRoute ? 0.14 : 0.98);
  setCircleOp(
    LAYER_IDS.stopsBrt,
    hasActiveRoute ? 0.08 : ['interpolate', ['linear'], ['zoom'], 12.2, 0, 12.6, 0.96],
  );
  setCircleOp(
    LAYER_IDS.stopsCrossFeeder,
    hasActiveRoute ? 0.04 : ['interpolate', ['linear'], ['zoom'], 13.0, 0, 13.4, 0.95],
  );
  setCircleOp(
    LAYER_IDS.stopsMikro,
    hasActiveRoute ? 0.03 : ['interpolate', ['linear'], ['zoom'], 13.7, 0, 14.1, 0.94],
  );

  const setTextOp = (id: string, val: number) => {
    if (map.getLayer(id)) map.setPaintProperty(id, 'text-opacity', val);
  };
  setTextOp(LAYER_IDS.stopsLabelInterchange, hasActiveRoute ? 0.24 : 0.94);
  setTextOp(LAYER_IDS.stopsLabelRailBrt, hasActiveRoute ? 0.14 : 0.92);
  setTextOp(LAYER_IDS.stopsLabelLocal, hasActiveRoute ? 0.08 : 0.9);
}

/** Backwards-compatible wrapper */
export function updateActiveRoutePaint(map: MapLibreMap, hasActiveRoute: boolean): void {
  const setLineOp = (id: string, val: number) => {
    if (map.getLayer(id)) map.setPaintProperty(id, 'line-opacity', val);
  };
  setLineOp(LAYER_IDS.linesRail, hasActiveRoute ? 0.18 : 0.94);
  setLineOp(LAYER_IDS.linesBrt, hasActiveRoute ? 0.15 : 0.88);
}

/**
 * Equirectangular projection tuned for Jakarta latitude (-6.21°S)
 * for the crisp interactive SVG fallback schematic.
 */
export interface SchematicProjection {
  project: (coord: Coord) => [number, number];
  unproject: (x: number, y: number) => Coord;
  bounds: [[number, number], [number, number]];
}

export function createJakartaSchematicProjection(
  width: number,
  height: number,
  insets: { left: number; right: number; top: number; bottom: number },
  bounds: [[number, number], [number, number]] = [
    [106.675, -6.382],
    [107.005, -6.082],
  ],
): SchematicProjection {
  const [[minLng, minLat], [maxLng, maxLat]] = bounds;
  const cosLat = Math.cos((-6.21 * Math.PI) / 180);

  const availW = Math.max(120, width - insets.left - insets.right);
  const availH = Math.max(120, height - insets.top - insets.bottom);

  const dataW = (maxLng - minLng) * cosLat;
  const dataH = maxLat - minLat;

  const scale = Math.min(availW / dataW, availH / dataH);
  const drawW = dataW * scale;
  const drawH = dataH * scale;
  const offsetX = insets.left + (availW - drawW) / 2;
  const offsetY = insets.top + (availH - drawH) / 2;

  return {
    bounds,
    project: ([lng, lat]: Coord): [number, number] => [
      offsetX + (lng - minLng) * cosLat * scale,
      offsetY + (maxLat - lat) * scale,
    ],
    unproject: (x: number, y: number): Coord => [
      minLng + (x - offsetX) / (cosLat * scale),
      maxLat - (y - offsetY) / scale,
    ],
  };
}

/** Approximate Core DKI Jakarta Bay coastline polygon (north edge) for schematic context */
export const JAKARTA_BAY_COASTLINE: Coord[] = [
  [106.64, -6.04],
  [107.04, -6.04],
  [107.04, -6.105],
  [106.94, -6.102],
  [106.895, -6.108],
  [106.868, -6.118],
  [106.842, -6.122],
  [106.818, -6.118],
  [106.798, -6.11],
  [106.768, -6.102],
  [106.725, -6.1],
  [106.64, -6.09],
];

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
