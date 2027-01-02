import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  Map as MapLibreMap,
  Marker,
  setWorkerUrl,
  type GeoJSONSource,
  type MapLayerMouseEvent,
} from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { MapPin, Navigation, X } from 'lucide-react';
import type { Coord, FloodZone, RouteEndpoint, RouteOption, Stop, TransitLine } from '../../types';
import { MapControls } from './MapControls';
import {
  isRoadRoutableMode,
  snapRouteLegsToRoads,
  type RoadSnapResult,
} from '../../lib/roadRouter';
import {
  IMAGE_IDS,
  JAKARTA_BAY_COASTLINE,
  JAKARTA_CENTER,
  JAKARTA_INITIAL_ZOOM,
  JAKARTA_MAX_BOUNDS,
  JAKARTA_MAX_ZOOM,
  JAKARTA_MIN_ZOOM,
  LAYER_IDS,
  MAP_STYLE_URLS,
  MODE_COLORS,
  MODE_SHORT_LABELS,
  PIN_COLORS,
  VISIBLE_STOP_LAYER_IDS,
  applyNetworkFiltersAndOpacity,
  buildActiveRouteGeoJson,
  buildLinesGeoJson,
  buildMikrotransLoopsGeoJson,
  buildStopsGeoJson,
  computeBounds,
  createJakartaSchematicProjection,
  ensureArrowImages,
  ensureTransitLayers,
  isFilterableMode,
  isValidCoord,
  prefersReducedMotion,
  resolveLineTier,
  syncActiveRouteSources,
  syncNetworkSources,
  type FilterableTransitMode,
} from './mapStyles';

export interface TransitMapProps {
  lines: TransitLine[];
  stops: Stop[];
  origin: RouteEndpoint | null;
  destination: RouteEndpoint | null;
  selectedRoute: RouteOption | null;
  enabledModes: Set<FilterableTransitMode>;
  onToggleMode: (mode: FilterableTransitMode) => void;
  pinDropTarget: 'origin' | 'destination' | null;
  onMapPick: (coord: Coord) => void;
  onSelectStopEndpoint: (stop: Stop, target: 'origin' | 'destination') => void;
  onGpsLocate?: () => void;
  gpsStatus?: 'idle' | 'loading' | 'error';
  leftInsetPx?: number;
  bottomInsetPx?: number;
  floodZones?: FloodZone[];
  /** Calm arrival Home mode: hides all symbol/text labels & disables interactions while staying mounted. */
  homeMode?: boolean;
  /** True when the mobile route sheet is expanded above its collapsed bar. */
  mobileSheetOpen?: boolean;
}

const FLOOD_SOURCE_ID = 'dipml-floods-src';
const FLOOD_FILL_LAYER_ID = 'dipml-floods-fill';
const FLOOD_OUTLINE_LAYER_ID = 'dipml-floods-outline';

interface FloodFeatureCollection {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    geometry: {
      type: 'Polygon';
      coordinates: [number, number][][];
    };
    properties: {
      id: string;
      name: string;
      severity: string;
    };
  }>;
}

function buildCircleRing(lng: number, lat: number, radiusKm: number, segments = 24): [number, number][] {
  const safeRadius = Math.max(0.25, radiusKm);
  const latDeg = safeRadius / 111.32;
  const lngDeg = safeRadius / (111.32 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const ring: [number, number][] = [];
  for (let i = 0; i <= segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    ring.push([
      Number((lng + Math.cos(theta) * lngDeg).toFixed(5)),
      Number((lat + Math.sin(theta) * latDeg).toFixed(5)),
    ]);
  }
  return ring;
}

function buildFloodZonesGeoJson(zones: FloodZone[] | undefined): FloodFeatureCollection {
  if (!zones || zones.length === 0) {
    return { type: 'FeatureCollection', features: [] };
  }
  const features: FloodFeatureCollection['features'] = [];
  for (const zone of zones) {
    if (!Number.isFinite(zone.lat) || !Number.isFinite(zone.lng)) continue;
    let rings: [number, number][][] | null = null;
    if (Array.isArray(zone.polygon) && zone.polygon.length > 0) {
      const validRings = zone.polygon
        .filter((ring) => Array.isArray(ring) && ring.length >= 3)
        .map((ring) => {
          const pts = ring.filter(
            (pt): pt is [number, number] =>
              Array.isArray(pt) &&
              pt.length >= 2 &&
              Number.isFinite(pt[0]) &&
              Number.isFinite(pt[1]),
          );
          if (pts.length < 3) return null;
          const first = pts[0];
          const last = pts[pts.length - 1];
          if (first[0] !== last[0] || first[1] !== last[1]) {
            return [...pts, [first[0], first[1]] as [number, number]];
          }
          return pts;
        })
        .filter((r): r is [number, number][] => r !== null && r.length >= 4);
      if (validRings.length > 0) rings = validRings;
    }
    if (!rings) {
      rings = [buildCircleRing(zone.lng, zone.lat, zone.radiusKm)];
    }
    features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: rings },
      properties: {
        id: zone.id,
        name: zone.name,
        severity: zone.severity,
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

function syncFloodZonesLayer(map: MapLibreMap, data: FloodFeatureCollection): void {
  const existing = map.getSource(FLOOD_SOURCE_ID) as GeoJSONSource | undefined;
  if (existing) {
    existing.setData(data as never);
    return;
  }
  if (data.features.length === 0) return;

  map.addSource(FLOOD_SOURCE_ID, {
    type: 'geojson',
    data: data as never,
  });

  const beforeId = map.getLayer(LAYER_IDS.linesCasingRail)
    ? LAYER_IDS.linesCasingRail
    : map.getLayer(LAYER_IDS.activeConnectors)
      ? LAYER_IDS.activeConnectors
      : undefined;

  if (!map.getLayer(FLOOD_FILL_LAYER_ID)) {
    map.addLayer(
      {
        id: FLOOD_FILL_LAYER_ID,
        type: 'fill',
        source: FLOOD_SOURCE_ID,
        paint: {
          'fill-color': [
            'match',
            ['get', 'severity'],
            'severe',
            '#b93a32',
            'moderate',
            '#b93a32',
            '#b45309',
          ],
          'fill-opacity': [
            'match',
            ['get', 'severity'],
            'severe',
            0.24,
            'moderate',
            0.16,
            0.13,
          ],
        },
      },
      beforeId,
    );
  }

  if (!map.getLayer(FLOOD_OUTLINE_LAYER_ID)) {
    map.addLayer(
      {
        id: FLOOD_OUTLINE_LAYER_ID,
        type: 'line',
        source: FLOOD_SOURCE_ID,
        paint: {
          'line-color': [
            'match',
            ['get', 'severity'],
            'severe',
            '#9f2222',
            'moderate',
            '#b93a32',
            '#a16207',
          ],
          'line-width': 1.8,
          'line-opacity': 0.65,
          'line-dasharray': [2, 2],
        },
      },
      beforeId,
    );
  }
}

const STYLE_LOAD_TIMEOUT_MS = 6500;

let workerConfigured = false;
function ensureMapLibreWorker(): void {
  if (workerConfigured) return;
  workerConfigured = true;
  try {
    setWorkerUrl(maplibreWorkerUrl);
  } catch (err) {
    console.warn('[DipJKT map] Failed to configure MapLibre worker URL', err);
  }
}

function createPinElement(
  letter: 'A' | 'B',
  color: string,
  label: string,
  isDropActive: boolean,
): HTMLDivElement {
  const wrap = document.createElement('div');
  wrap.className = 'dipjkt-pin-marker';
  wrap.setAttribute('aria-label', label);
  wrap.setAttribute('role', 'img');
  wrap.style.cssText =
    'position:relative;display:flex;flex-direction:column;align-items:center;pointer-events:auto;user-select:none;';

  if (isDropActive) {
    const ring = document.createElement('div');
    ring.style.cssText = `position:absolute;top:-5px;left:-5px;width:40px;height:40px;border-radius:9999px;border:2px solid ${color};opacity:0.42;pointer-events:none;`;
    wrap.appendChild(ring);
  }

  const badge = document.createElement('div');
  badge.textContent = letter;
  badge.style.cssText = [
    'width:30px',
    'height:30px',
    'border-radius:9999px',
    `background:${color}`,
    'border:2.5px solid #FFFFFF',
    'color:#FFFFFF',
    'font-size:13px',
    'font-weight:800',
    'line-height:1',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'box-shadow:0 3px 10px rgba(24,27,32,0.28)',
    isDropActive ? 'cursor:grab;' : 'cursor:default;',
  ].join(';');

  const stem = document.createElement('div');
  stem.style.cssText = [
    'width:0',
    'height:0',
    'margin-top:-2px',
    'border-left:5px solid transparent',
    'border-right:5px solid transparent',
    `border-top:7px solid ${color}`,
    'filter:drop-shadow(0 2px 2px rgba(24,27,32,0.22))',
  ].join(';');

  wrap.appendChild(badge);
  wrap.appendChild(stem);
  return wrap;
}

function TransitMapComponent({
  lines,
  stops,
  origin,
  destination,
  selectedRoute,
  enabledModes,
  onToggleMode,
  pinDropTarget,
  onMapPick,
  onSelectStopEndpoint,
  onGpsLocate,
  gpsStatus = 'idle',
  leftInsetPx = 0,
  bottomInsetPx = 0,
  floodZones,
  homeMode = false,
  mobileSheetOpen = false,
}: TransitMapProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapElRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const originMarkerRef = useRef<Marker | null>(null);
  const destMarkerRef = useRef<Marker | null>(null);

  const [mapRetryCount, setMapRetryCount] = useState(0);
  const [useSchematic, setUseSchematic] = useState(false);
  const [containerSize, setContainerSize] = useState({ width: 1280, height: 800 });
  const [selectedStop, setSelectedStop] = useState<Stop | null>(null);
  const [popupPoint, setPopupPoint] = useState<{ x: number; y: number } | null>(null);
  const [snappedState, setSnappedState] = useState<{
    routeId: string;
    legs: Record<string, RoadSnapResult>;
  } | null>(null);

  // Refs to avoid stale closures inside MapLibre listeners
  const styleIndexRef = useRef(0);
  const styleReadyRef = useRef(false);
  const lastFittedKeyRef = useRef<string>('');
  const userMovedForRouteRef = useRef<string>('');
  const onMapPickRef = useRef(onMapPick);
  const pinDropTargetRef = useRef(pinDropTarget);
  const stopsByIdRef = useRef<Map<string, Stop>>(new Map());
  const selectedStopRef = useRef<Stop | null>(null);
  const homeModeRef = useRef(homeMode);
  const prevHomeModeRef = useRef(homeMode);
  const savedSymbolVisibilityRef = useRef<Map<string, 'visible' | 'none'>>(new Map());
  const homeHideTimerRef = useRef<number | null>(null);
  const symbolsHiddenRef = useRef(homeMode);

  onMapPickRef.current = onMapPick;
  pinDropTargetRef.current = pinDropTarget;
  selectedStopRef.current = selectedStop;
  homeModeRef.current = homeMode;

  const stopsById = useMemo(() => {
    const map = new Map<string, Stop>();
    for (const s of stops) map.set(s.id, s);
    return map;
  }, [stops]);
  stopsByIdRef.current = stopsById;

  const linesById = useMemo(() => {
    const map = new Map<string, TransitLine>();
    for (const l of lines) map.set(l.id, l);
    return map;
  }, [lines]);

  // Only apply snapped road paths that belong to the currently selected route
  const activeSnappedLegs = useMemo(() => {
    if (!selectedRoute || !snappedState || snappedState.routeId !== selectedRoute.id) {
      return undefined;
    }
    return snappedState.legs;
  }, [selectedRoute, snappedState]);

  // Gate road-snapping strictly on route ID so object-identity churn doesn't re-fetch/re-sync
  const selectedRouteId = selectedRoute?.id ?? null;
  const selectedRouteRef = useRef<RouteOption | null>(selectedRoute);
  selectedRouteRef.current = selectedRoute;

  // Asynchronously snap walk / ojol_moto / ojol_car legs onto real OSM streets
  useEffect(() => {
    const route = selectedRouteRef.current;
    if (!selectedRouteId || !route) {
      setSnappedState(null);
      return;
    }
    const hasRoadLeg = route.legs.some((leg) => isRoadRoutableMode(leg.mode));
    if (!hasRoadLeg) {
      return;
    }

    const controller = new AbortController();
    const targetRouteId = selectedRouteId;

    snapRouteLegsToRoads(route, { signal: controller.signal }).then((legs) => {
      if (controller.signal.aborted) return;
      const anySnapped = Object.values(legs).some((res) => res.snapped);
      if (anySnapped) {
        setSnappedState({ routeId: targetRouteId, legs });
      }
    });

    return () => {
      controller.abort();
    };
  }, [selectedRouteId]);

  // Full network GeoJSON memoized strictly on [lines, stops] — zero re-serialization on toggles!
  const linesGeoJson = useMemo(() => buildLinesGeoJson(lines), [lines]);
  const mikroLoopsGeoJson = useMemo(() => buildMikrotransLoopsGeoJson(lines), [lines]);
  const stopsGeoJson = useMemo(() => buildStopsGeoJson(stops, lines), [stops, lines]);
  const activeRouteGeo = useMemo(
    () => buildActiveRouteGeoJson(selectedRoute, activeSnappedLegs),
    [selectedRoute, activeSnappedLegs],
  );
  const floodGeoJson = useMemo(() => buildFloodZonesGeoJson(floodZones), [floodZones]);

  const latestDataRef = useRef({
    linesGeoJson,
    mikroLoopsGeoJson,
    stopsGeoJson,
    activeRouteGeo,
    floodGeoJson,
    enabledModes,
    hasActiveRoute: Boolean(selectedRoute),
  });
  latestDataRef.current = {
    linesGeoJson,
    mikroLoopsGeoJson,
    stopsGeoJson,
    activeRouteGeo,
    floodGeoJson,
    enabledModes,
    hasActiveRoute: Boolean(selectedRoute),
  };

  // Track container size for safe fitBounds padding & SVG schematic projection
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const update = () => {
      setContainerSize({
        width: el.clientWidth || window.innerWidth,
        height: el.clientHeight || window.innerHeight,
      });
    };
    update();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  // Safe padding helper so MapLibre never throws on narrow mobile viewports
  const getSafePadding = useCallback(
    (width: number, height: number) => {
      const isDesktop = width >= 1024;
      const rawLeft = isDesktop ? Math.max(40, leftInsetPx + 36) : 32;
      const rawRight = isDesktop ? 72 : 52;
      const rawTop = isDesktop ? 76 : 168;
      const rawBottom = isDesktop ? 72 : Math.max(76, bottomInsetPx + 52);

      const horizMax = width * 0.72;
      const horizSum = rawLeft + rawRight;
      const hScale = horizSum > horizMax && horizSum > 0 ? horizMax / horizSum : 1;

      const vertMax = height * 0.72;
      const vertSum = rawTop + rawBottom;
      const vScale = vertSum > vertMax && vertSum > 0 ? vertMax / vertSum : 1;

      return {
        left: Math.round(rawLeft * hScale),
        right: Math.round(rawRight * hScale),
        top: Math.round(rawTop * vScale),
        bottom: Math.round(rawBottom * vScale),
      };
    },
    [leftInsetPx, bottomInsetPx],
  );

  // Sync popup screen coordinates while panning/zooming in WebGL mode
  const updatePopupAnchor = useCallback((stop: Stop | null) => {
    if (!stop) {
      setPopupPoint(null);
      return;
    }
    const map = mapRef.current;
    if (map && !useSchematic) {
      const p = map.project(stop.coord);
      setPopupPoint({ x: p.x, y: p.y });
    }
  }, [useSchematic]);

  const setMapInteractionsEnabled = useCallback((map: MapLibreMap, enabled: boolean) => {
    const handlers = [
      map.dragPan,
      map.scrollZoom,
      map.boxZoom,
      map.keyboard,
      map.doubleClickZoom,
      map.touchZoomRotate,
    ];
    for (const h of handlers) {
      if (!h) continue;
      if (enabled) h.enable();
      else h.disable();
    }
    // Keep rotation disabled (initialized with dragRotate: false)
    map.dragRotate?.disable();
  }, []);

  const setSymbolLayersHidden = useCallback(
    (map: MapLibreMap, hide: boolean) => {
      const style = map.getStyle();
      const layers = style?.layers ?? [];
      if (layers.length === 0) return;

      if (hide) {
        symbolsHiddenRef.current = true;
        for (const layer of layers) {
          if (layer.type !== 'symbol') continue;
          const current = map.getLayoutProperty(layer.id, 'visibility');
          const normCurrent: 'visible' | 'none' = current === 'none' ? 'none' : 'visible';
          if (!savedSymbolVisibilityRef.current.has(layer.id)) {
            savedSymbolVisibilityRef.current.set(layer.id, normCurrent);
          }
          if (normCurrent !== 'none') {
            map.setLayoutProperty(layer.id, 'visibility', 'none');
          }
        }
      } else {
        symbolsHiddenRef.current = false;
        for (const layer of layers) {
          if (layer.type !== 'symbol') continue;
          const saved = savedSymbolVisibilityRef.current.get(layer.id);
          if (saved === undefined) continue;
          const current = map.getLayoutProperty(layer.id, 'visibility');
          const normCurrent: 'visible' | 'none' = current === 'none' ? 'none' : 'visible';
          if (normCurrent !== saved) {
            map.setLayoutProperty(layer.id, 'visibility', saved);
          }
        }
        savedSymbolVisibilityRef.current.clear();
        // Re-sync DipJKT mode-driven visibility (e.g. mikroArrows) cleanly
        const d = latestDataRef.current;
        applyNetworkFiltersAndOpacity(map, {
          enabledModes: d.enabledModes,
          hasActiveRoute: d.hasActiveRoute,
        });
      }
    },
    [],
  );

  // Apply all transit layers once per style load
  const initLayersNow = useCallback((map: MapLibreMap) => {
    if (!styleReadyRef.current) return;
    const d = latestDataRef.current;
    try {
      ensureTransitLayers(map, {
        linesData: d.linesGeoJson,
        mikroLoopsData: d.mikroLoopsGeoJson,
        stopsData: d.stopsGeoJson,
        activeLegsData: d.activeRouteGeo.legs,
        activeMikroData: d.activeRouteGeo.mikroLegs,
        activeOjolData: d.activeRouteGeo.ojolLegs,
        activeConnectorsData: d.activeRouteGeo.connectors,
        activeTransfersData: d.activeRouteGeo.transfers,
        enabledModes: d.enabledModes,
        hasActiveRoute: d.hasActiveRoute,
      });
      syncFloodZonesLayer(map, d.floodGeoJson);
      if (homeModeRef.current) {
        setMapInteractionsEnabled(map, false);
        setSymbolLayersHidden(map, true);
      } else {
        setMapInteractionsEnabled(map, true);
      }
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn('[DipJKT map] Failed to upsert transit layers', err);
      } else {
        console.warn('[DipJKT map] Layer update error:', err instanceof Error ? err.message : err);
      }
    }
  }, [setMapInteractionsEnabled, setSymbolLayersHidden]);

  // Close stop popup with Escape
  useEffect(() => {
    if (!selectedStop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedStop(null);
        setPopupPoint(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selectedStop]);

  // Initialize MapLibre GL once (with OpenFreeMap -> Carto Positron -> SVG fallback)
  useEffect(() => {
    const el = mapElRef.current;
    if (!el || useSchematic) return;

    let cancelled = false;
    let loadTimer: number | null = null;
    styleIndexRef.current = 0;
    styleReadyRef.current = false;

    const clearLoadTimer = () => {
      if (loadTimer !== null) {
        window.clearTimeout(loadTimer);
        loadTimer = null;
      }
    };

    const activateSchematic = () => {
      clearLoadTimer();
      if (!cancelled) {
        setUseSchematic(true);
      }
    };

    const scheduleFallbackTimer = (map: MapLibreMap) => {
      clearLoadTimer();
      loadTimer = window.setTimeout(() => {
        if (cancelled || styleReadyRef.current) return;
        const nextIdx = styleIndexRef.current + 1;
        if (nextIdx < MAP_STYLE_URLS.length) {
          styleIndexRef.current = nextIdx;
          try {
            map.setStyle(MAP_STYLE_URLS[nextIdx]);
            scheduleFallbackTimer(map);
          } catch {
            activateSchematic();
          }
        } else {
          activateSchematic();
        }
      }, STYLE_LOAD_TIMEOUT_MS);
    };

    let map: MapLibreMap;
    try {
      ensureMapLibreWorker();
      map = new MapLibreMap({
        container: el,
        style: MAP_STYLE_URLS[0],
        center: JAKARTA_CENTER,
        zoom: JAKARTA_INITIAL_ZOOM,
        minZoom: JAKARTA_MIN_ZOOM,
        maxZoom: JAKARTA_MAX_ZOOM,
        maxBounds: JAKARTA_MAX_BOUNDS,
        attributionControl: false,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
      });
    } catch {
      activateSchematic();
      return;
    }

    mapRef.current = map;

    const handleStyleLoad = () => {
      if (cancelled) return;
      clearLoadTimer();
      styleReadyRef.current = true;
      initLayersNow(map);
    };

    const handleStyleData = () => {
      if (cancelled) return;
      // Guarantee newly added vector style layers never flash labels while on Home
      if (homeModeRef.current && symbolsHiddenRef.current) {
        try {
          setSymbolLayersHidden(map, true);
        } catch {
          // Safe during mid-swap style transitions
        }
      }
    };

    const handleImageMissing = (e: { id: string }) => {
      if (cancelled) return;
      if (
        e.id === IMAGE_IDS.mikroArrow ||
        e.id === IMAGE_IDS.mikroArrowActive ||
        e.id === IMAGE_IDS.ojolMotoArrow ||
        e.id === IMAGE_IDS.ojolCarArrow
      ) {
        ensureArrowImages(map);
      }
    };

    const handleError = (e: { error?: { message?: string } }) => {
      if (cancelled) return;
      const msg = e.error?.message ?? '';
      // Fatal worker or WebGL failures always switch to SVG schematic, even after style JSON loads
      if (/worker failed|failed to fetch worker|webgl|context lost|context creation/i.test(msg)) {
        activateSchematic();
        return;
      }
      if (styleReadyRef.current) return;
      const nextIdx = styleIndexRef.current + 1;
      if (nextIdx < MAP_STYLE_URLS.length) {
        styleIndexRef.current = nextIdx;
        clearLoadTimer();
        try {
          map.setStyle(MAP_STYLE_URLS[nextIdx]);
          scheduleFallbackTimer(map);
        } catch {
          activateSchematic();
        }
      } else {
        activateSchematic();
      }
    };

    const handleClick = (e: MapLayerMouseEvent) => {
      if (cancelled || homeModeRef.current) return;
      if (pinDropTargetRef.current !== null) {
        setSelectedStop(null);
        setPopupPoint(null);
        onMapPickRef.current([
          Number(e.lngLat.lng.toFixed(6)),
          Number(e.lngLat.lat.toFixed(6)),
        ]);
        return;
      }

      const layersToQuery = VISIBLE_STOP_LAYER_IDS.filter((id) => Boolean(map.getLayer(id)));
      if (layersToQuery.length > 0) {
        const hitPad = 12;
        const bbox: [[number, number], [number, number]] = [
          [e.point.x - hitPad, e.point.y - hitPad],
          [e.point.x + hitPad, e.point.y + hitPad],
        ];
        const hits = map.queryRenderedFeatures(bbox, { layers: layersToQuery });
        const hitId = hits[0]?.properties?.id;
        if (typeof hitId === 'string') {
          const stop = stopsByIdRef.current.get(hitId);
          if (stop) {
            setSelectedStop(stop);
            const pt = map.project(stop.coord);
            setPopupPoint({ x: pt.x, y: pt.y });
            return;
          }
        }
      }

      setSelectedStop(null);
      setPopupPoint(null);
    };

    const handleMouseMove = (e: MapLayerMouseEvent) => {
      if (homeModeRef.current) return;
      if (pinDropTargetRef.current !== null) {
        map.getCanvas().style.cursor = 'crosshair';
        return;
      }
      const layersToQuery = VISIBLE_STOP_LAYER_IDS.filter((id) => Boolean(map.getLayer(id)));
      if (layersToQuery.length === 0) return;
      const hitPad = 8;
      const bbox: [[number, number], [number, number]] = [
        [e.point.x - hitPad, e.point.y - hitPad],
        [e.point.x + hitPad, e.point.y + hitPad],
      ];
      const hits = map.queryRenderedFeatures(bbox, { layers: layersToQuery });
      map.getCanvas().style.cursor = hits.length > 0 ? 'pointer' : '';
    };

    const handleMouseLeave = () => {
      map.getCanvas().style.cursor = pinDropTargetRef.current !== null ? 'crosshair' : '';
    };

    const handleMoveOrZoom = () => {
      const curr = selectedStopRef.current;
      if (curr) {
        const p = map.project(curr.coord);
        setPopupPoint({ x: p.x, y: p.y });
      }
    };

    const canvas = map.getCanvas();
    const handleContextLost = (ev: Event) => {
      ev.preventDefault();
      activateSchematic();
    };
    canvas.addEventListener('webglcontextlost', handleContextLost, false);

    const handleUserMoveStart = (ev: { originalEvent?: unknown }) => {
      if (ev.originalEvent) {
        userMovedForRouteRef.current = lastFittedKeyRef.current;
      }
    };

    map.on('style.load', handleStyleLoad);
    map.on('styledata', handleStyleData);
    map.on('styleimagemissing', handleImageMissing);
    map.on('error', handleError);
    map.on('click', handleClick);
    map.on('mousemove', handleMouseMove);
    map.on('mouseout', handleMouseLeave);
    map.on('movestart', handleUserMoveStart);
    map.on('move', handleMoveOrZoom);
    map.on('zoom', handleMoveOrZoom);

    scheduleFallbackTimer(map);

    return () => {
      cancelled = true;
      clearLoadTimer();
      if (homeHideTimerRef.current !== null) {
        window.clearTimeout(homeHideTimerRef.current);
        homeHideTimerRef.current = null;
      }
      savedSymbolVisibilityRef.current.clear();
      canvas.removeEventListener('webglcontextlost', handleContextLost, false);
      originMarkerRef.current?.remove();
      originMarkerRef.current = null;
      destMarkerRef.current?.remove();
      destMarkerRef.current = null;
      map.remove();
      mapRef.current = null;
      styleReadyRef.current = false;
    };
  }, [useSchematic, mapRetryCount, initLayersNow, setSymbolLayersHidden]);

  // Sync interactions & symbol-layer visibility whenever homeMode toggles (never per-frame)
  useEffect(() => {
    const wasHome = prevHomeModeRef.current;
    prevHomeModeRef.current = homeMode;

    if (homeHideTimerRef.current !== null) {
      window.clearTimeout(homeHideTimerRef.current);
      homeHideTimerRef.current = null;
    }

    if (homeMode) {
      setSelectedStop(null);
      setPopupPoint(null);
    }

    const map = mapRef.current;
    if (!map || useSchematic) return;

    setMapInteractionsEnabled(map, !homeMode);

    if (!styleReadyRef.current) {
      symbolsHiddenRef.current = homeMode;
      return;
    }

    if (homeMode) {
      if (!wasHome) {
        // Transition false -> true: let paper veil cover map (~380ms) before hiding text
        homeHideTimerRef.current = window.setTimeout(() => {
          homeHideTimerRef.current = null;
          if (homeModeRef.current && mapRef.current && styleReadyRef.current) {
            try {
              setSymbolLayersHidden(mapRef.current, true);
            } catch {
              // Ignore if style is mid-swap
            }
          }
        }, 380);
      } else {
        setSymbolLayersHidden(map, true);
      }
    } else {
      // Transition true -> false: restore symbols cleanly right as veil starts lifting
      setSymbolLayersHidden(map, false);
    }

    return () => {
      if (homeHideTimerRef.current !== null) {
        window.clearTimeout(homeHideTimerRef.current);
        homeHideTimerRef.current = null;
      }
    };
  }, [homeMode, useSchematic, setMapInteractionsEnabled, setSymbolLayersHidden]);

  // Sync cursor state immediately when pin-drop toggles
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useSchematic) return;
    map.getCanvas().style.cursor = pinDropTarget !== null ? 'crosshair' : '';
  }, [pinDropTarget, useSchematic]);

  // Update heavy network sources strictly when `lines`/`stops` dataset changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useSchematic || !styleReadyRef.current) return;
    try {
      syncNetworkSources(map, {
        linesData: linesGeoJson,
        mikroLoopsData: mikroLoopsGeoJson,
        stopsData: stopsGeoJson,
      });
    } catch (err) {
      console.warn('[DipJKT map] Network source sync error:', err instanceof Error ? err.message : err);
    }
  }, [linesGeoJson, mikroLoopsGeoJson, stopsGeoJson, useSchematic]);

  // Update lightweight active route sources on route / road-snap change
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useSchematic || !styleReadyRef.current) return;
    try {
      syncActiveRouteSources(map, activeRouteGeo);
    } catch (err) {
      console.warn('[DipJKT map] Active route sync error:', err instanceof Error ? err.message : err);
    }
  }, [activeRouteGeo, useSchematic]);

  // Update optional PetaBencana flood zone polygons when live data arrives
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useSchematic || !styleReadyRef.current) return;
    try {
      syncFloodZonesLayer(map, floodGeoJson);
    } catch (err) {
      console.warn('[DipJKT map] Flood overlay sync error:', err instanceof Error ? err.message : err);
    }
  }, [floodGeoJson, useSchematic, mapRetryCount]);

  // Update GPU-side filters, solo-mode overrides, & opacity on mode toggle / route presence
  const hasActiveRouteBool = Boolean(selectedRouteId);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useSchematic || !styleReadyRef.current) return;
    try {
      applyNetworkFiltersAndOpacity(map, {
        enabledModes,
        hasActiveRoute: hasActiveRouteBool,
      });
      // Re-hide symbol layers immediately if a filter toggle occurred while in Home mode
      if (homeModeRef.current && symbolsHiddenRef.current) {
        setSymbolLayersHidden(map, true);
      }
    } catch (err) {
      console.warn('[DipJKT map] Filter/opacity update error:', err instanceof Error ? err.message : err);
    }
  }, [enabledModes, hasActiveRouteBool, useSchematic, setSymbolLayersHidden]);

  // Gate marker DOM recreation strictly on primitive coord/label values
  const originLng = origin?.coord[0] ?? null;
  const originLat = origin?.coord[1] ?? null;
  const originLabel = origin?.label ?? '';
  const destLng = destination?.coord[0] ?? null;
  const destLat = destination?.coord[1] ?? null;
  const destLabel = destination?.label ?? '';

  // Sync custom HTML/DOM A & B markers on MapLibre
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useSchematic) return;

    const updateMarker = (
      ref: React.MutableRefObject<Marker | null>,
      lng: number | null,
      lat: number | null,
      label: string,
      letter: 'A' | 'B',
      color: string,
      isTarget: boolean,
    ) => {
      ref.current?.remove();
      ref.current = null;

      if (lng === null || lat === null) return;
      const coord: Coord = [lng, lat];
      if (!isValidCoord(coord)) return;

      const el = createPinElement(letter, color, label, isTarget);
      const marker = new Marker({
        element: el,
        anchor: 'bottom',
        draggable: isTarget,
      })
        .setLngLat(coord)
        .addTo(map);

      if (isTarget) {
        marker.on('dragend', () => {
          const ll = marker.getLngLat();
          onMapPickRef.current([
            Number(ll.lng.toFixed(6)),
            Number(ll.lat.toFixed(6)),
          ]);
        });
      }

      ref.current = marker;
    };

    updateMarker(
      originMarkerRef,
      originLng,
      originLat,
      originLabel,
      'A',
      PIN_COLORS.origin,
      pinDropTarget === 'origin',
    );
    updateMarker(
      destMarkerRef,
      destLng,
      destLat,
      destLabel,
      'B',
      PIN_COLORS.destination,
      pinDropTarget === 'destination',
    );

    return () => {
      originMarkerRef.current?.remove();
      originMarkerRef.current = null;
      destMarkerRef.current?.remove();
      destMarkerRef.current = null;
    };
  }, [originLng, originLat, originLabel, destLng, destLat, destLabel, pinDropTarget, useSchematic, mapRetryCount]);

  // Smooth fitBounds on route / endpoint changes with asymmetric insets
  useEffect(() => {
    const map = mapRef.current;
    if (!map || useSchematic) return;

    const routeCoords = activeRouteGeo.coords;
    const fitCoords: Coord[] = [...routeCoords];
    if (origin && isValidCoord(origin.coord)) fitCoords.push(origin.coord);
    if (destination && isValidCoord(destination.coord)) fitCoords.push(destination.coord);

    const modeKey = containerSize.width >= 1024 ? 'desk' : 'mob';
    const snappedTag = activeSnappedLegs ? ':snapped' : '';
    const key = selectedRoute
      ? `route:${selectedRoute.id}:${modeKey}:left${leftInsetPx}${snappedTag}`
      : `pts:${modeKey}:${origin?.coord.join(',') ?? ''}|${destination?.coord.join(',') ?? ''}`;

    if (fitCoords.length === 0 || key === lastFittedKeyRef.current) return;

    // Don't hijack camera after user manually pans the same active route while road snap arrives
    const baseRouteKey = selectedRoute
      ? `route:${selectedRoute.id}:${modeKey}:left${leftInsetPx}`
      : '';
    if (
      activeSnappedLegs &&
      baseRouteKey &&
      userMovedForRouteRef.current === baseRouteKey
    ) {
      lastFittedKeyRef.current = key;
      return;
    }

    // Avoid hijacking camera while user is dragging/clicking pin-drop
    if (pinDropTarget !== null && !selectedRoute) return;

    lastFittedKeyRef.current = key;

    const reduced = prefersReducedMotion();
    const padding = getSafePadding(containerSize.width, containerSize.height);

    if (fitCoords.length === 1) {
      map.easeTo({
        center: fitCoords[0],
        zoom: Math.max(map.getZoom(), 13.5),
        padding,
        duration: reduced ? 0 : 500,
      });
      return;
    }

    const bounds = computeBounds(fitCoords);
    if (!bounds) return;

    // Degenerate identical points check
    if (
      Math.abs(bounds[0][0] - bounds[1][0]) < 0.0005 &&
      Math.abs(bounds[0][1] - bounds[1][1]) < 0.0005
    ) {
      map.easeTo({
        center: bounds[0],
        zoom: 14.5,
        padding,
        duration: reduced ? 0 : 500,
      });
      return;
    }

    try {
      map.fitBounds(bounds, {
        padding,
        maxZoom: 15.2,
        duration: reduced ? 0 : 650,
      });
    } catch {
      // Safe fallback if container is mid-layout
    }
  }, [
    selectedRoute,
    activeSnappedLegs,
    activeRouteGeo.coords,
    origin,
    destination,
    pinDropTarget,
    leftInsetPx,
    bottomInsetPx,
    containerSize.width,
    containerSize.height,
    getSafePadding,
    useSchematic,
  ]);

  // Update popup anchor if selectedStop changes
  useEffect(() => {
    if (selectedStop && !useSchematic) {
      updatePopupAnchor(selectedStop);
    }
  }, [selectedStop, useSchematic, updatePopupAnchor]);

  const handleZoomIn = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    map.zoomIn({ duration: prefersReducedMotion() ? 0 : 250 });
  }, []);

  const handleZoomOut = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    map.zoomOut({ duration: prefersReducedMotion() ? 0 : 250 });
  }, []);

  const handleResetView = useCallback(() => {
    const map = mapRef.current;
    if (!map || useSchematic) return;
    const padding = getSafePadding(containerSize.width, containerSize.height);
    map.flyTo({
      center: JAKARTA_CENTER,
      zoom: JAKARTA_INITIAL_ZOOM,
      padding,
      duration: prefersReducedMotion() ? 0 : 600,
    });
  }, [containerSize.width, containerSize.height, getSafePadding, useSchematic]);

  const handleRetryTiles = useCallback(() => {
    setUseSchematic(false);
    setMapRetryCount((c) => c + 1);
  }, []);

  // SVG Schematic projection (used only when WebGL or both tile providers fail)
  const schematicProj = useMemo(() => {
    const isDesktop = containerSize.width >= 1024;
    const insets = {
      left: isDesktop ? Math.max(24, leftInsetPx + 24) : 20,
      right: isDesktop ? 56 : 56,
      top: isDesktop ? 48 : 158,
      bottom: isDesktop ? 64 : Math.max(68, bottomInsetPx + 52),
    };
    return createJakartaSchematicProjection(
      containerSize.width,
      containerSize.height,
      insets,
    );
  }, [containerSize.width, containerSize.height, leftInsetPx, bottomInsetPx]);

  const handleSchematicClick = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (pinDropTarget === null) {
      setSelectedStop(null);
      setPopupPoint(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const [lng, lat] = schematicProj.unproject(x, y);
    onMapPick([Number(lng.toFixed(6)), Number(lat.toFixed(6))]);
  };

  const handleSchematicStopClick = (e: ReactMouseEvent, stop: Stop) => {
    e.stopPropagation();
    if (pinDropTarget !== null) {
      onMapPick(stop.coord);
      return;
    }
    const [x, y] = schematicProj.project(stop.coord);
    setSelectedStop(stop);
    setPopupPoint({ x, y });
  };

  // Clamp popup cleanly inside visible canvas bounds
  const clampedPopupStyle = useMemo<React.CSSProperties>(() => {
    const popupW = 264;
    const estPopupH = 196;
    const isDesktop = containerSize.width >= 1024;
    const minX = (isDesktop ? leftInsetPx + 14 : 12) + popupW / 2;
    const maxX = Math.max(minX, containerSize.width - 12 - popupW / 2);
    const minY = (isDesktop ? 64 : 168) + estPopupH;
    const maxY = Math.max(minY, containerSize.height - (isDesktop ? 24 : bottomInsetPx + 18));

    const rawX = popupPoint?.x ?? containerSize.width / 2;
    const rawY = (popupPoint?.y ?? containerSize.height / 2) - 16;

    const x = Math.min(Math.max(rawX, minX), maxX);
    const y = Math.min(Math.max(rawY, minY), maxY);

    return {
      left: `${Math.round(x)}px`,
      top: `${Math.round(y)}px`,
      width: `${popupW}px`,
      transform: 'translate(-50%, -100%)',
    };
  }, [popupPoint, containerSize.width, containerSize.height, leftInsetPx, bottomInsetPx]);

  const bayPolygonPoints = useMemo(
    () =>
      JAKARTA_BAY_COASTLINE.map((c) => schematicProj.project(c).join(',')).join(' '),
    [schematicProj],
  );

  const hasActiveRoute = Boolean(selectedRoute);
  const isSheetCoveringScreen = bottomInsetPx > 460;

  return (
    <div
      ref={containerRef}
      style={
        {
          '--dip-map-bottom': `${Math.max(0, bottomInsetPx)}px`,
        } as React.CSSProperties
      }
      className={`isolate relative h-full w-full overflow-hidden bg-[#f3f1ec] max-lg:[&_.maplibregl-ctrl-bottom-right]:right-auto max-lg:[&_.maplibregl-ctrl-bottom-right]:left-3 max-lg:[&_.maplibregl-ctrl-bottom-right]:bottom-[calc(var(--dip-map-bottom)+64px)] max-lg:[&_.maplibregl-ctrl-bottom-right]:transition-opacity max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl]:m-0 max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl]:float-left max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib]:rounded-full max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib]:border max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib]:border-[#1d2530]/12 max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib]:max-w-[calc(100vw-88px)] max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-inner]:pr-2 max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:h-11 max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:w-11 max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:min-h-[44px] max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:min-w-[44px] max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:relative max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:right-auto max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:bottom-auto max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:top-auto max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:bg-center max-lg:[&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-attrib-button]:bg-no-repeat ${
        isSheetCoveringScreen
          ? 'max-lg:[&_.maplibregl-ctrl-bottom-right]:pointer-events-none max-lg:[&_.maplibregl-ctrl-bottom-right]:opacity-0'
          : ''
      } ${homeMode ? 'pointer-events-none [&_.maplibregl-ctrl]:opacity-0 [&_.maplibregl-ctrl]:pointer-events-none' : pinDropTarget ? 'cursor-crosshair' : ''}`}
      aria-label={t('map.ariaLabel')}
      aria-hidden={homeMode || undefined}
    >
      {/* WebGL MapLibre GL canvas container */}
      {!useSchematic && (
        <div
          ref={mapElRef}
          className="h-full w-full"
          style={{ cursor: pinDropTarget ? 'crosshair' : undefined }}
        />
      )}

      {/* Civic SVG Schematic fallback — ensures the map is NEVER an empty grey box */}
      {useSchematic && (
        <svg
          viewBox={`0 0 ${containerSize.width} ${containerSize.height}`}
          className={`h-full w-full select-none bg-[#f3f1ec] ${
            pinDropTarget ? 'cursor-crosshair' : 'cursor-default'
          }`}
          role="img"
          aria-label={t('map.fallbackMapTitle')}
          onClick={handleSchematicClick}
        >
          <defs>
            <marker
              id="dipjkt-svg-arrow"
              viewBox="0 0 10 10"
              refX="5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto"
            >
              <path
                d="M2 1.8 L8 5 L2 8.2"
                fill="none"
                stroke="#9A4D00"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </marker>
            <marker
              id="dipjkt-svg-arrow-active"
              viewBox="0 0 10 10"
              refX="5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto"
            >
              <path
                d="M2 1.8 L8 5 L2 8.2"
                fill="none"
                stroke="#7C2D12"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </marker>
          </defs>

          {/* Subtle civic coordinate grid */}
          <g stroke="#E3E1D8" strokeWidth="1">
            {[106.75, 106.79, 106.83, 106.87, 106.91].map((lng) => {
              const [x1, y1] = schematicProj.project([lng, -6.34]);
              const [x2, y2] = schematicProj.project([lng, -6.08]);
              return <line key={lng} x1={x1} y1={y1} x2={x2} y2={y2} />;
            })}
            {[-6.12, -6.16, -6.2, -6.24, -6.28].map((lat) => {
              const [x1, y1] = schematicProj.project([106.69, lat]);
              const [x2, y2] = schematicProj.project([106.97, lat]);
              return <line key={lat} x1={x1} y1={y1} x2={x2} y2={y2} />;
            })}
          </g>

          {/* Subtle Jakarta Bay shoreline at north */}
          <polygon points={bayPolygonPoints} fill="#D9E5EC" stroke="#B7CAD6" strokeWidth="1.2" />

          {/* Quiet Jakarta region labels (hidden in calm arrival Home mode) */}
          {!homeMode && (
          <g
            fill="#8D96A0"
            fontSize="11"
            fontWeight="600"
            letterSpacing="0.06em"
            textAnchor="middle"
            style={{ pointerEvents: 'none' }}
          >
            {(
              [
                ['JAKARTA PUSAT', [106.83, -6.18]],
                ['JAKARTA SELATAN', [106.81, -6.272]],
                ['JAKARTA BARAT', [106.768, -6.168]],
                ['JAKARTA TIMUR', [106.892, -6.215]],
                ['JAKARTA UTARA', [106.845, -6.132]],
              ] as Array<[string, Coord]>
            ).map(([label, coord]) => {
              const [x, y] = schematicProj.project(coord);
              return (
                <text key={label} x={x} y={y}>
                  {label}
                </text>
              );
            })}
          </g>
          )}

          {/* Optional live PetaBencana flood polygons in schematic fallback */}
          {floodGeoJson.features.length > 0 && (
            <g aria-hidden="true">
              {floodGeoJson.features.map((feat) => {
                const outer = feat.geometry.coordinates[0];
                if (!outer || outer.length < 3) return null;
                const pts = outer.map((c) => schematicProj.project(c).join(',')).join(' ');
                const isSevereOrMod =
                  feat.properties.severity === 'severe' || feat.properties.severity === 'moderate';
                return (
                  <polygon
                    key={`flood-${feat.properties.id}`}
                    points={pts}
                    fill={isSevereOrMod ? '#b93a32' : '#b45309'}
                    fillOpacity={feat.properties.severity === 'severe' ? 0.24 : 0.15}
                    stroke={isSevereOrMod ? '#9f2222' : '#a16207'}
                    strokeWidth="1.5"
                    strokeDasharray="4 3"
                    strokeOpacity="0.65"
                  />
                );
              })}
            </g>
          )}

          {/* Background transit lines (schematic prioritizes rail + BRT to prevent spaghetti) */}
          <g opacity={hasActiveRoute ? 0.2 : 1}>
            {lines.map((line) => {
              if (isFilterableMode(line.mode) && !enabledModes.has(line.mode)) return null;
              const tier = resolveLineTier(line);
              const mikroSolo = enabledModes.size === 1 && enabledModes.has('mikrotrans');
              const tjSolo = enabledModes.size === 1 && enabledModes.has('tj');
              if (tier === 'mikrotrans' && !mikroSolo) return null;
              if ((tier === 'cross' || tier === 'feeder') && !tjSolo) return null;

              const isRail = tier === 'rail';
              const isMikro = tier === 'mikrotrans';
              const color = line.color || MODE_COLORS[line.mode];
              const strokeWidth = isRail ? 3.8 : tier === 'brt' ? 2.8 : 2.0;

              return line.paths.map((path, idx) => {
                const pts = path
                  .filter(isValidCoord)
                  .map((c) => schematicProj.project(c).join(','))
                  .join(' ');
                if (!pts) return null;

                return (
                  <g key={`${line.id}-${idx}`} opacity={isMikro || tier === 'feeder' ? 0.6 : 1}>
                    <polyline
                      points={pts}
                      fill="none"
                      stroke="#FFFFFF"
                      strokeWidth={strokeWidth + 2.2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    <polyline
                      points={pts}
                      fill="none"
                      stroke={color}
                      strokeWidth={strokeWidth}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray={isMikro ? '7 5' : undefined}
                      markerMid={
                        isMikro && (line.isLoop || line.oneWay)
                          ? 'url(#dipjkt-svg-arrow)'
                          : undefined
                      }
                    />
                  </g>
                );
              });
            })}
          </g>

          {/* Background stops (schematic prioritizes rail + interchange nodes) */}
          <g opacity={hasActiveRoute ? 0.28 : 1}>
            {stops.map((stop) => {
              if (!isValidCoord(stop.coord)) return null;
              const stopTier = resolveLineTier({ mode: stop.mode, code: '' });
              if (!stop.isInterchange && stopTier !== 'rail') return null;

              const primaryEnabled = isFilterableMode(stop.mode)
                ? enabledModes.has(stop.mode)
                : true;
              const anyLineEnabled = stop.lineIds.some((id) => {
                const l = linesById.get(id);
                return l ? (isFilterableMode(l.mode) ? enabledModes.has(l.mode) : true) : false;
              });
              if (!primaryEnabled && !anyLineEnabled) return null;

              const [x, y] = schematicProj.project(stop.coord);
              const color = MODE_COLORS[stop.mode] || '#1d2530';
              return (
                <g
                  key={stop.id}
                  onClick={(e) => handleSchematicStopClick(e, stop)}
                  className="cursor-pointer"
                >
                  <circle cx={x} cy={y} r={12} fill="transparent" />
                  <circle
                    cx={x}
                    cy={y}
                    r={stop.isInterchange ? 5.2 : 3.2}
                    fill="#FFFFFF"
                    stroke={stop.isInterchange ? '#1d2530' : color}
                    strokeWidth={stop.isInterchange ? 2.4 : 1.7}
                  />
                  {!homeMode && stop.isInterchange && (
                    <text
                      x={x}
                      y={y + 16}
                      fontSize="10.5"
                      fontWeight="600"
                      textAnchor="middle"
                      fill="#1d2530"
                      stroke="#FFFFFF"
                      strokeWidth="3"
                      paintOrder="stroke"
                      style={{ pointerEvents: 'none' }}
                    >
                      {stop.name}
                    </text>
                  )}
                </g>
              );
            })}
          </g>

          {/* Active route legs */}
          {selectedRoute && (
            <g>
              {activeRouteGeo.connectors.features.map((conn) => {
                const pts = conn.geometry.coordinates
                  .map((c) => schematicProj.project(c).join(','))
                  .join(' ');
                return (
                  <polyline
                    key={conn.properties.id}
                    points={pts}
                    fill="none"
                    stroke={conn.properties.color}
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeDasharray="1 5"
                    opacity="0.75"
                  />
                );
              })}

              {activeRouteGeo.legs.features.map((feat) => {
                const coords = feat.geometry.coordinates;
                if (coords.length < 2) return null;
                const pts = coords.map((c) => schematicProj.project(c).join(',')).join(' ');
                const { color, casingColor, isMikrotrans, isOjol, isWalk, isSnapped } =
                  feat.properties;
                const dash = isMikrotrans
                  ? '8 5'
                  : isOjol && !isSnapped
                    ? '6 5'
                    : isWalk
                      ? '0.5 6'
                      : undefined;
                const width = isWalk ? 4.2 : isOjol ? (isSnapped ? 5.0 : 4.4) : isMikrotrans ? 4.8 : 6.0;

                return (
                  <g key={feat.properties.id}>
                    <polyline
                      points={pts}
                      fill="none"
                      stroke="#FFFFFF"
                      strokeWidth={width + 4.8}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    {isOjol && isSnapped && (
                      <polyline
                        points={pts}
                        fill="none"
                        stroke={casingColor}
                        strokeWidth={width + 1.8}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        opacity="0.9"
                      />
                    )}
                    <polyline
                      points={pts}
                      fill="none"
                      stroke={color}
                      strokeWidth={width}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray={dash}
                      markerMid={isMikrotrans ? 'url(#dipjkt-svg-arrow-active)' : undefined}
                    />
                  </g>
                );
              })}

              {activeRouteGeo.transfers.features.map((feat) => {
                const [x, y] = schematicProj.project(feat.geometry.coordinates);
                return (
                  <circle
                    key={feat.properties.id}
                    cx={x}
                    cy={y}
                    r={6}
                    fill="#FFFFFF"
                    stroke={feat.properties.kind === 'hail' ? '#d97706' : '#1d2530'}
                    strokeWidth={2.6}
                  />
                );
              })}
            </g>
          )}

          {/* Start A / End B pins in schematic mode */}
          {origin && isValidCoord(origin.coord) && (() => {
            const [x, y] = schematicProj.project(origin.coord);
            return (
              <g transform={`translate(${x}, ${y})`} style={{ pointerEvents: 'none' }}>
                <path d="M-5 -10 L0 -1 L5 -10 Z" fill={PIN_COLORS.origin} />
                <circle
                  cx={0}
                  cy={-22}
                  r={14}
                  fill={PIN_COLORS.origin}
                  stroke="#FFFFFF"
                  strokeWidth={2.5}
                />
                <text
                  x={0}
                  y={-17.5}
                  textAnchor="middle"
                  fill="#FFFFFF"
                  fontSize="12"
                  fontWeight="800"
                >
                  A
                </text>
              </g>
            );
          })()}

          {destination && isValidCoord(destination.coord) && (() => {
            const [x, y] = schematicProj.project(destination.coord);
            return (
              <g transform={`translate(${x}, ${y})`} style={{ pointerEvents: 'none' }}>
                <path d="M-5 -10 L0 -1 L5 -10 Z" fill={PIN_COLORS.destination} />
                <circle
                  cx={0}
                  cy={-22}
                  r={14}
                  fill={PIN_COLORS.destination}
                  stroke="#FFFFFF"
                  strokeWidth={2.5}
                />
                <text
                  x={0}
                  y={-17.5}
                  textAnchor="middle"
                  fill="#FFFFFF"
                  fontSize="12"
                  fontWeight="800"
                >
                  B
                </text>
              </g>
            );
          })()}
        </svg>
      )}

      {/* Subtle pin-drop hint pill */}
      {!homeMode && pinDropTarget && (
        <div
          role="status"
          aria-live="polite"
          style={
            {
              '--dip-map-left': `${Math.max(0, leftInsetPx)}px`,
              '--dip-map-bottom': `${Math.max(0, bottomInsetPx)}px`,
            } as React.CSSProperties
          }
          className="pointer-events-none absolute z-20 flex justify-center max-lg:inset-x-3 max-lg:bottom-[calc(var(--dip-map-bottom)+116px)] lg:left-[calc(var(--dip-map-left)+16px)] lg:right-4 lg:top-4"
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-[#1d2530]/15 bg-[#1d2530] px-4 py-2 text-xs font-semibold text-[#fcfbf9] shadow-[0_6px_18px_rgba(29,37,48,0.22)]">
            <span
              className="inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-extrabold text-white"
              style={{
                backgroundColor:
                  pinDropTarget === 'origin' ? '#3F4752' : PIN_COLORS.destination,
              }}
            >
              {pinDropTarget === 'origin' ? t('map.startPinLabel') : t('map.endPinLabel')}
            </span>
            <span>
              {pinDropTarget === 'origin'
                ? t('map.pinDropHintOrigin')
                : t('map.pinDropHintDestination')}
            </span>
          </div>
        </div>
      )}

      {/* Lightweight stop inspector popup (shared across WebGL & schematic fallback) */}
      {!homeMode && selectedStop && (
        <div
          role="dialog"
          aria-label={selectedStop.name}
          style={clampedPopupStyle}
          className="absolute z-30 rounded-2xl border border-[#1d2530]/14 bg-[#fcfbf9] p-3.5 text-[#1d2530] shadow-[0_8px_24px_rgba(29,37,48,0.14)]"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="mb-1 flex flex-wrap items-center gap-1.5">
                <span
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white"
                  style={{
                    backgroundColor:
                      selectedStop.mode === 'mikrotrans'
                        ? '#b45309'
                        : MODE_COLORS[selectedStop.mode] || '#1d2530',
                  }}
                >
                  {isFilterableMode(selectedStop.mode)
                    ? t(`modes.${selectedStop.mode}`, MODE_SHORT_LABELS[selectedStop.mode])
                    : selectedStop.mode}
                </span>
                {selectedStop.isInterchange && (
                  <span className="inline-flex items-center rounded-md border border-[#1d2530]/20 bg-[#f3f1ec] px-1.5 py-0.5 text-[10px] font-semibold text-[#1d2530]">
                    {t('map.interchange')}
                  </span>
                )}
              </div>
              <h3 className="truncate text-sm font-bold leading-snug text-[#1d2530]">
                {selectedStop.name}
              </h3>
              <p className="text-xs text-[#5a6270]">{selectedStop.district}</p>
            </div>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={() => {
                setSelectedStop(null);
                setPopupPoint(null);
              }}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#5a6270] transition hover:bg-[#e6e2d9]/60 hover:text-[#1d2530] focus-visible:outline-2 focus-visible:outline-[#2c5877] lg:h-8 lg:w-8"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {selectedStop.lineIds.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {selectedStop.lineIds.slice(0, 4).map((lineId) => {
                const line = linesById.get(lineId);
                if (!line) return null;
                return (
                  <span
                    key={lineId}
                    className="inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold"
                    style={{
                      borderColor: `${line.color || MODE_COLORS[line.mode]}55`,
                      color: '#1d2530',
                      backgroundColor: `${line.color || MODE_COLORS[line.mode]}12`,
                    }}
                  >
                    {line.code}
                  </span>
                );
              })}
            </div>
          )}

          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                onSelectStopEndpoint(selectedStop, 'origin');
                setSelectedStop(null);
                setPopupPoint(null);
              }}
              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[#1d2530] px-2.5 text-xs font-semibold text-[#fcfbf9] transition hover:bg-[#2a3442] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2c5877]"
            >
              <MapPin className="h-3.5 w-3.5 shrink-0" />
              <span>{t('map.stopStartHere')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onSelectStopEndpoint(selectedStop, 'destination');
                setSelectedStop(null);
                setPopupPoint(null);
              }}
              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[#C83E37]/30 bg-[#C83E37]/10 px-2.5 text-xs font-semibold text-[#9B2923] transition hover:bg-[#C83E37]/18 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C83E37]"
            >
              <Navigation className="h-3.5 w-3.5 shrink-0" />
              <span>{t('map.stopGoHere')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Floating map controls (mode filters, legend, GPS, reset, zoom) */}
      <MapControls
        enabledModes={enabledModes}
        onToggleMode={onToggleMode}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onResetView={handleResetView}
        onGpsLocate={onGpsLocate}
        gpsStatus={gpsStatus}
        leftInsetPx={leftInsetPx}
        bottomInsetPx={bottomInsetPx}
        isSchematicMode={useSchematic}
        onRetryTiles={handleRetryTiles}
        lineCount={lines.length}
        stopCount={stops.length}
        homeMode={homeMode}
        mobileSheetOpen={mobileSheetOpen}
      />
    </div>
  );
}

export const TransitMap = memo(TransitMapComponent);
export default TransitMap;
