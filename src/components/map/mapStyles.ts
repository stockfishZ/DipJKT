import type { Map as MapLibreMap, GeoJSONSource, LayerSpecification } from 'maplibre-gl';
import type { Coord, RouteOption, Stop, TransitLine, TransitMode } from '../../types';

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

/** Greater Jakarta clamp so users stay within navigable bounds */
export const JAKARTA_MAX_BOUNDS: [[number, number], [number, number]] = [
  [106.66, -6.4],
  [107.02, -6.04],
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
  activeTransfers: 'dipjkt-active-transfers',
} as const;

export const LAYER_IDS = {
  linesCasing: 'dipjkt-lines-casing',
  linesRail: 'dipjkt-lines-rail',
  linesBrt: 'dipjkt-lines-brt',
  linesMikro: 'dipjkt-lines-mikrotrans',
  mikroArrows: 'dipjkt-mikrotrans-arrows',
  stopsCircle: 'dipjkt-stops-circle',
  stopsHit: 'dipjkt-stops-hit',
  stopsLabelInterchange: 'dipjkt-stops-label-interchange',
  stopsLabelRegular: 'dipjkt-stops-label-regular',
  activeHalo: 'dipjkt-active-halo',
  activeSolid: 'dipjkt-active-solid',
  activeMikro: 'dipjkt-active-mikrotrans',
  activeMikroArrows: 'dipjkt-active-mikrotrans-arrows',
  activeOjol: 'dipjkt-active-ojol',
  activeWalk: 'dipjkt-active-walk',
  activeTransfers: 'dipjkt-active-transfers',
} as const;

export const IMAGE_IDS = {
  mikroArrow: 'dipjkt-arrow-mikro',
  mikroArrowActive: 'dipjkt-arrow-mikro-active',
} as const;

/** Authoritative DipJKT linen-harbour + Jakarta civic-wayfinding palette (no violet/lavender) */
export const MODE_COLORS: Record<TransitMode, string> = {
  mrt: '#00668f',
  lrt: '#c83e37',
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
  color: string;
  isLoop: boolean;
  oneWay: boolean;
  is24h: boolean;
}

export interface StopFeatureProps {
  id: string;
  name: string;
  mode: TransitMode;
  district: string;
  isInterchange: boolean;
  lineIds: string;
  color: string;
}

export interface ActiveLegFeatureProps {
  id: string;
  mode: TransitMode;
  color: string;
  lineCode: string;
  isRail: boolean;
  isBrt: boolean;
  isMikrotrans: boolean;
  isOjol: boolean;
  isWalk: boolean;
}

export interface TransferFeatureProps {
  id: string;
  name: string;
  mode: TransitMode;
  color: string;
  kind: 'transfer' | 'hail';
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

export function buildLinesGeoJson(
  lines: TransitLine[],
  enabledModes: Set<FilterableTransitMode>,
): GeoFeatureCollection<GeoLineString, LineFeatureProps> {
  const features: GeoFeature<GeoLineString, LineFeatureProps>[] = [];

  for (const line of lines) {
    if (isFilterableMode(line.mode) && !enabledModes.has(line.mode)) continue;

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

export function buildMikrotransLoopsGeoJson(
  lines: TransitLine[],
  enabledModes: Set<FilterableTransitMode>,
): GeoFeatureCollection<GeoLineString, LineFeatureProps> {
  if (!enabledModes.has('mikrotrans')) {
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

export function buildStopsGeoJson(
  stops: Stop[],
  lines: TransitLine[],
  enabledModes: Set<FilterableTransitMode>,
): GeoFeatureCollection<GeoPoint, StopFeatureProps> {
  const lineModeById = new Map<string, TransitMode>();
  for (const line of lines) {
    lineModeById.set(line.id, line.mode);
  }

  const features: GeoFeature<GeoPoint, StopFeatureProps>[] = [];

  for (const stop of stops) {
    if (!isValidCoord(stop.coord)) continue;

    const primaryEnabled = isFilterableMode(stop.mode) ? enabledModes.has(stop.mode) : true;
    const anyLineEnabled = stop.lineIds.some((id) => {
      const lm = lineModeById.get(id);
      return lm ? (isFilterableMode(lm) ? enabledModes.has(lm) : true) : false;
    });

    if (!primaryEnabled && !anyLineEnabled) continue;

    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: stop.coord },
      properties: {
        id: stop.id,
        name: stop.name,
        mode: stop.mode,
        district: stop.district,
        isInterchange: Boolean(stop.isInterchange),
        lineIds: stop.lineIds.join(','),
        color: MODE_COLORS[stop.mode] || '#1d2530',
      },
    });
  }

  return { type: 'FeatureCollection', features };
}

export function buildActiveRouteGeoJson(route: RouteOption | null): {
  legs: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
  mikroLegs: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
  transfers: GeoFeatureCollection<GeoPoint, TransferFeatureProps>;
  coords: Coord[];
} {
  if (!route) {
    return {
      legs: emptyFeatureCollection(),
      mikroLegs: emptyFeatureCollection(),
      transfers: emptyFeatureCollection(),
      coords: [],
    };
  }

  const legFeatures: GeoFeature<GeoLineString, ActiveLegFeatureProps>[] = [];
  const mikroFeatures: GeoFeature<GeoLineString, ActiveLegFeatureProps>[] = [];
  const transferFeatures: GeoFeature<GeoPoint, TransferFeatureProps>[] = [];
  const allCoords: Coord[] = [];

  route.legs.forEach((leg, idx) => {
    const coords = leg.geometry.filter(isValidCoord);
    if (coords.length === 0) return;

    allCoords.push(...coords);

    const isRail = leg.mode === 'mrt' || leg.mode === 'lrt' || leg.mode === 'krl';
    const isBrt = leg.mode === 'tj';
    const isMikrotrans = leg.mode === 'mikrotrans';
    const isOjol = leg.mode === 'ojol_moto' || leg.mode === 'ojol_car';
    const isWalk = leg.mode === 'walk';
    const color = getLegDisplayColor(leg.mode, leg.color);

    if (coords.length >= 2) {
      const feature: GeoFeature<GeoLineString, ActiveLegFeatureProps> = {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: coords },
        properties: {
          id: leg.id || `leg-${idx}`,
          mode: leg.mode,
          color,
          lineCode: leg.lineCode || '',
          isRail,
          isBrt,
          isMikrotrans,
          isOjol,
          isWalk,
        },
      };
      legFeatures.push(feature);

      if (isMikrotrans) {
        mikroFeatures.push(feature);
      }
    }

    // Mark leg transitions (excluding very start of leg 0 & very end of final leg, handled by A/B pins)
    if (idx > 0) {
      const transferPoint = coords[0];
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

  // Outer contrast halo so chevron reads cleanly over dashes & street labels
  ctx.beginPath();
  ctx.moveTo(backX, cy - halfH);
  ctx.lineTo(tipX, cy);
  ctx.lineTo(backX, cy + halfH);
  ctx.strokeStyle = haloColor;
  ctx.lineWidth = 6.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Crisp directional arrow stroke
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
    if (img) {
      map.addImage(IMAGE_IDS.mikroArrow, img, { pixelRatio: 2 });
    }
  }
  if (!map.hasImage(IMAGE_IDS.mikroArrowActive)) {
    const img = createArrowImageData('#7C2D12', 'rgba(255,255,255,1)', 30);
    if (img) {
      map.addImage(IMAGE_IDS.mikroArrowActive, img, { pixelRatio: 2 });
    }
  }
}

export function upsertTransitLayers(
  map: MapLibreMap,
  options: {
    linesData: GeoFeatureCollection<GeoLineString, LineFeatureProps>;
    mikroLoopsData: GeoFeatureCollection<GeoLineString, LineFeatureProps>;
    stopsData: GeoFeatureCollection<GeoPoint, StopFeatureProps>;
    activeLegsData: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
    activeMikroData: GeoFeatureCollection<GeoLineString, ActiveLegFeatureProps>;
    activeTransfersData: GeoFeatureCollection<GeoPoint, TransferFeatureProps>;
    hasActiveRoute: boolean;
  },
): void {
  ensureArrowImages(map);

  const upsertSource = (id: string, data: unknown) => {
    const existing = map.getSource(id) as GeoJSONSource | undefined;
    if (existing) {
      existing.setData(data as Parameters<GeoJSONSource['setData']>[0]);
    } else {
      map.addSource(id, {
        type: 'geojson',
        data: data as Parameters<GeoJSONSource['setData']>[0],
      });
    }
  };

  upsertSource(SOURCE_IDS.lines, options.linesData);
  upsertSource(SOURCE_IDS.mikroLoops, options.mikroLoopsData);
  upsertSource(SOURCE_IDS.stops, options.stopsData);
  upsertSource(SOURCE_IDS.activeLegs, options.activeLegsData);
  upsertSource(SOURCE_IDS.activeMikro, options.activeMikroData);
  upsertSource(SOURCE_IDS.activeTransfers, options.activeTransfersData);

  const textFont = pickBasemapFont(map);

  const layers: LayerSpecification[] = [
    // Subtle white casing underneath network lines for crisp civic contrast over muted streets
    {
      id: LAYER_IDS.linesCasing,
      type: 'line',
      source: SOURCE_IDS.lines,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#FFFFFF',
        'line-opacity': options.hasActiveRoute ? 0.14 : 0.72,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.6, 13, 6.2, 16, 8.2],
      },
    },
    // Rail (MRT / LRT / KRL) — thickest solid civic lines
    {
      id: LAYER_IDS.linesRail,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['in', ['get', 'mode'], ['literal', ['mrt', 'lrt', 'krl']]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': options.hasActiveRoute ? 0.18 : 0.92,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2.2, 12.5, 3.6, 15.5, 5.2],
      },
    },
    // TransJakarta BRT — crisp solid medium lines
    {
      id: LAYER_IDS.linesBrt,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['==', ['get', 'mode'], 'tj'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': options.hasActiveRoute ? 0.16 : 0.84,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.7, 12.5, 2.8, 15.5, 4.2],
      },
    },
    // Mikrotrans (JakLingko) — crisp orange dashed loops
    {
      id: LAYER_IDS.linesMikro,
      type: 'line',
      source: SOURCE_IDS.lines,
      filter: ['==', ['get', 'mode'], 'mikrotrans'],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': options.hasActiveRoute ? 0.18 : 0.9,
        'line-dasharray': [2.2, 1.6],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.6, 12.5, 2.5, 15.5, 3.6],
      },
    },
    // Directional arrows along Mikrotrans loops
    {
      id: LAYER_IDS.mikroArrows,
      type: 'symbol',
      source: SOURCE_IDS.mikroLoops,
      minzoom: 10.6,
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 11, 86, 13, 62, 15.5, 48],
        'icon-image': IMAGE_IDS.mikroArrow,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 10.6, 0.78, 13.5, 0.95, 16, 1.08],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'icon-rotation-alignment': 'map',
        'icon-keep-upright': false,
      },
      paint: {
        'icon-opacity': options.hasActiveRoute ? 0.16 : 0.96,
      },
    },
    // Visible station & stop circles (interchanges slightly larger; zoom interpolate at top level)
    {
      id: LAYER_IDS.stopsCircle,
      type: 'circle',
      source: SOURCE_IDS.stops,
      paint: {
        'circle-radius': [
          'interpolate',
          ['linear'],
          ['zoom'],
          10,
          ['case', ['==', ['get', 'isInterchange'], true], 3.8, 2.2],
          12.5,
          ['case', ['==', ['get', 'isInterchange'], true], 5.6, 3.6],
          15.5,
          ['case', ['==', ['get', 'isInterchange'], true], 7.4, 5.2],
        ],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': [
          'case',
          ['==', ['get', 'isInterchange'], true],
          '#1d2530',
          ['get', 'color'],
        ],
        'circle-stroke-width': ['case', ['==', ['get', 'isInterchange'], true], 2.4, 1.7],
        'circle-opacity': options.hasActiveRoute ? 0.24 : 0.98,
        'circle-stroke-opacity': options.hasActiveRoute ? 0.26 : 0.98,
      },
    },
    // Generous invisible hit circle so tapping stops on phones feels reliable
    {
      id: LAYER_IDS.stopsHit,
      type: 'circle',
      source: SOURCE_IDS.stops,
      paint: {
        'circle-radius': ['case', ['==', ['get', 'isInterchange'], true], 18, 14],
        'circle-color': '#000000',
        'circle-opacity': 0,
      },
    },
    // Zoom-aware clean station labels — split layers so no illegal ['zoom'] in filter
    {
      id: LAYER_IDS.stopsLabelInterchange,
      type: 'symbol',
      source: SOURCE_IDS.stops,
      minzoom: 11.7,
      filter: ['==', ['get', 'isInterchange'], true],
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
        'text-opacity': options.hasActiveRoute ? 0.35 : 0.94,
        'text-halo-color': 'rgba(255,255,255,0.96)',
        'text-halo-width': 1.6,
        'text-halo-blur': 0.2,
      },
    },
    {
      id: LAYER_IDS.stopsLabelRegular,
      type: 'symbol',
      source: SOURCE_IDS.stops,
      minzoom: 13.0,
      filter: ['!=', ['get', 'isInterchange'], true],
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
        'text-opacity': options.hasActiveRoute ? 0.35 : 0.94,
        'text-halo-color': 'rgba(255,255,255,0.96)',
        'text-halo-width': 1.6,
        'text-halo-blur': 0.2,
      },
    },
    // Active route crisp white halo (no neon glow; zoom interpolate at top level)
    {
      id: LAYER_IDS.activeHalo,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#FFFFFF',
        'line-opacity': 0.96,
        'line-width': [
          'interpolate',
          ['linear'],
          ['zoom'],
          10,
          ['case', ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]], 7.6, 6.2],
          13,
          ['case', ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]], 10.2, 8.2],
          16,
          ['case', ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]], 12.2, 9.8],
        ],
      },
    },
    // Active route solid Rail & BRT legs
    {
      id: LAYER_IDS.activeSolid,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['any', ['==', ['get', 'isRail'], true], ['==', ['get', 'isBrt'], true]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4.4, 13, 6.0, 16, 7.4],
      },
    },
    // Active route Mikrotrans dashed orange leg
    {
      id: LAYER_IDS.activeMikro,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['==', ['get', 'isMikrotrans'], true],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-dasharray': [2.2, 1.3],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.6, 13, 4.8, 16, 6.0],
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
    // Active route Ojol dashed green/teal bridge leg
    {
      id: LAYER_IDS.activeOjol,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['==', ['get', 'isOjol'], true],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-dasharray': [1.8, 1.4],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.4, 13, 4.6, 16, 5.6],
      },
    },
    // Active route Walking dotted slate leg
    {
      id: LAYER_IDS.activeWalk,
      type: 'line',
      source: SOURCE_IDS.activeLegs,
      filter: ['==', ['get', 'isWalk'], true],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-dasharray': [0.35, 1.45],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.0, 13, 4.0, 16, 4.8],
      },
    },
    // Active transfer / boarding / hail-along-curb dots
    {
      id: LAYER_IDS.activeTransfers,
      type: 'circle',
      source: SOURCE_IDS.activeTransfers,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 4.8, 13, 6.2, 16, 7.6],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'hail'], '#d97706', '#1d2530'],
        'circle-stroke-width': 2.6,
      },
    },
  ];

  for (const layer of layers) {
    if (!map.getLayer(layer.id)) {
      map.addLayer(layer);
    }
  }
}

export function updateActiveRoutePaint(map: MapLibreMap, hasActiveRoute: boolean): void {
  const setLineOp = (layerId: string, val: number) => {
    if (map.getLayer(layerId)) {
      map.setPaintProperty(layerId, 'line-opacity', val);
    }
  };

  setLineOp(LAYER_IDS.linesCasing, hasActiveRoute ? 0.14 : 0.72);
  setLineOp(LAYER_IDS.linesRail, hasActiveRoute ? 0.18 : 0.92);
  setLineOp(LAYER_IDS.linesBrt, hasActiveRoute ? 0.16 : 0.84);
  setLineOp(LAYER_IDS.linesMikro, hasActiveRoute ? 0.18 : 0.9);
  if (map.getLayer(LAYER_IDS.mikroArrows)) {
    map.setPaintProperty(LAYER_IDS.mikroArrows, 'icon-opacity', hasActiveRoute ? 0.16 : 0.96);
  }
  if (map.getLayer(LAYER_IDS.stopsCircle)) {
    map.setPaintProperty(LAYER_IDS.stopsCircle, 'circle-opacity', hasActiveRoute ? 0.24 : 0.98);
    map.setPaintProperty(
      LAYER_IDS.stopsCircle,
      'circle-stroke-opacity',
      hasActiveRoute ? 0.26 : 0.98,
    );
  }
  if (map.getLayer(LAYER_IDS.stopsLabelInterchange)) {
    map.setPaintProperty(
      LAYER_IDS.stopsLabelInterchange,
      'text-opacity',
      hasActiveRoute ? 0.35 : 0.94,
    );
  }
  if (map.getLayer(LAYER_IDS.stopsLabelRegular)) {
    map.setPaintProperty(
      LAYER_IDS.stopsLabelRegular,
      'text-opacity',
      hasActiveRoute ? 0.35 : 0.94,
    );
  }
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
    [106.752, -6.322],
    [106.932, -6.108],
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
  [106.66, -6.04],
  [107.02, -6.04],
  [107.02, -6.105],
  [106.94, -6.102],
  [106.895, -6.108],
  [106.868, -6.118],
  [106.842, -6.122],
  [106.818, -6.118],
  [106.798, -6.11],
  [106.768, -6.102],
  [106.725, -6.1],
  [106.66, -6.09],
];

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
