import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Clock,
  Map as MapIcon,
  MapPinned,
  PanelLeftClose,
  PanelLeftOpen,
  WifiOff,
  X,
} from 'lucide-react';
import { TransitMap } from './components/map/TransitMap';
import {
  TRANSIT_FILTER_MODES,
  type FilterableTransitMode,
} from './components/map/mapStyles';
import { PreferencesDrawer } from './components/modals/PreferencesDrawer';
import { ReportModal } from './components/modals/ReportModal';
import { TutorialDrawer } from './components/modals/TutorialDrawer';
import { ConditionChips } from './components/planner/ConditionChips';
import { DipmlTimePicker } from './components/planner/DipmlTimePicker';
import { LiveContextPill } from './components/planner/LiveContextPill';
import { RouteDetail } from './components/planner/RouteDetail';
import { RouteList } from './components/planner/RouteList';
import { SearchBar } from './components/planner/SearchBar';
import { TopControls } from './components/planner/TopControls';
import { PLACES } from './data/places';
import { nearestKecamatan, preferredKotaFromDistrict } from './data/kecamatan';
import { STOPS, TRANSIT_LINES } from './data/transitNetwork';
import { formatIdrShort, haversineMeters } from './engine/geo';
import { DEFAULT_PREFERENCES, routeTrip } from './engine/router';
import { setLanguage } from './i18n';
import {
  ApiClientError,
  fetchHealth,
  fetchNetwork,
  fetchReportCount,
  routeTripApi,
} from './lib/api';
import {
  LIVE_CONTEXT_TTL_MS,
  fetchLiveContext,
  filterDkiAlerts,
  loadCachedLiveContext,
} from './lib/liveContext';
import {
  clearRecentTrips,
  loadLang,
  loadMistakeReports,
  loadPreferences,
  loadRecentTrips,
  resetPreferences,
  savePreferences,
  saveRecentTrip,
  type RecentTrip,
} from './lib/storage';
import type {
  ConditionId,
  Coord,
  JakartaRegionId,
  Lang,
  LiveContext,
  Preferences,
  RouteEndpoint,
  RouteOption,
  RouteRequest,
  RouteResponse,
  Stop,
  TransitLine,
} from './types';

const AUTO_LIVE_RAIN_STORAGE_KEY = 'dipjkt_auto_live_rain_v1';
const PLACE_DISTRICT_BY_ID = new Map(PLACES.map((p) => [p.id, p.district]));

function resolvePreferredKota(
  endpoint: RouteEndpoint | null,
  stops: Stop[],
): JakartaRegionId | undefined {
  if (!endpoint) return undefined;
  if (endpoint.placeId) {
    const placeDistrict = PLACE_DISTRICT_BY_ID.get(endpoint.placeId);
    const fromPlace = preferredKotaFromDistrict(placeDistrict);
    if (fromPlace) return fromPlace;
  }
  const matchedStop = stops.find(
    (s) => s.name === endpoint.label || `stop-${s.id}` === endpoint.placeId,
  );
  return preferredKotaFromDistrict(matchedStop?.district);
}

function loadAutoLiveRain(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const raw = window.localStorage.getItem(AUTO_LIVE_RAIN_STORAGE_KEY);
    return raw === null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

type BackendStatus = 'checking' | 'connected' | 'offline';

type SheetSnap = 'collapsed' | 'half' | 'expanded';

function DipBrandMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 256 256"
      fill="none"
      aria-hidden="true"
      className="shrink-0 text-ink"
    >
      <path
        fill="currentColor"
        d="M 64 24 H 192 A 40 40 0 0 1 232 64 V 148 H 188 A 45 45 0 0 1 146.46 120.31 A 85 85 0 0 0 68 68 H 24 V 64 A 40 40 0 0 1 64 24 Z"
      />
      <path
        fill="currentColor"
        d="M 24 108 H 68 A 45 45 0 0 1 109.54 135.69 A 85 85 0 0 0 188 188 H 232 V 192 A 40 40 0 0 1 192 232 H 64 A 40 40 0 0 1 24 192 Z"
      />
    </svg>
  );
}

function useViewport() {
  const [size, setSize] = useState(() => ({
    width: typeof window === 'undefined' ? 1280 : window.innerWidth,
    height: typeof window === 'undefined' ? 800 : window.innerHeight,
  }));

  useEffect(() => {
    const onResize = () => {
      setSize({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return size;
}

function buildRouteSummaryText(
  route: RouteOption | null,
  origin: RouteEndpoint | null,
  destination: RouteEndpoint | null,
): string | null {
  if (!origin || !destination) return null;
  if (!route) return `${origin.label} → ${destination.label}`;
  const codes = route.legs
    .filter((leg) => leg.mode !== 'walk')
    .map((leg) => leg.lineCode || leg.mode.toUpperCase())
    .join(' → ');
  const fare = `${formatIdrShort(route.totalFareIdr[0])}–${formatIdrShort(route.totalFareIdr[1]).replace(/^Rp/, '')}`;
  const dur = `${route.totalDurationMin[0]}–${route.totalDurationMin[1]} min`;
  return `${origin.label} → ${destination.label} (${codes || 'Walk'}, ${dur}, ${fare})`;
}

function arePrefsCustom(prefs: Preferences): boolean {
  return (
    prefs.maxWalkMeters !== DEFAULT_PREFERENCES.maxWalkMeters ||
    prefs.allowOjolMoto !== DEFAULT_PREFERENCES.allowOjolMoto ||
    prefs.allowOjolCar !== DEFAULT_PREFERENCES.allowOjolCar ||
    prefs.maxBudgetIdr !== DEFAULT_PREFERENCES.maxBudgetIdr ||
    prefs.maxTransfers !== DEFAULT_PREFERENCES.maxTransfers
  );
}

export default function App() {
  const { t, i18n } = useTranslation();
  const { width: viewportW, height: viewportH } = useViewport();
  const isDesktop = viewportW >= 1024;

  // Language & persisted state
  const [lang, setLangState] = useState<Lang>(() => {
    const stored = loadLang();
    if (i18n.language === 'id' || i18n.language === 'en') return i18n.language;
    return stored;
  });
  const [preferences, setPreferences] = useState<Preferences>(() => loadPreferences());
  const [recentTrips, setRecentTrips] = useState<RecentTrip[]>(() => loadRecentTrips());
  const [reportCount, setReportCount] = useState<number>(() => loadMistakeReports().length);
  const [reportCountSource, setReportCountSource] = useState<'server' | 'local'>('local');

  // Rust backend connectivity & canonical network refresh (zero-flash from bundled JSON)
  const [backendStatus, setBackendStatus] = useState<BackendStatus>('checking');
  const [networkLines, setNetworkLines] = useState<TransitLine[]>(TRANSIT_LINES);
  const [networkStops, setNetworkStops] = useState<Stop[]>(STOPS);
  const [routeResponse, setRouteResponse] = useState<RouteResponse | null>(null);
  const [routeErrorKind, setRouteErrorKind] = useState<'none' | 'outOfJakarta' | 'generic'>('none');
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeUsingFallback, setRouteUsingFallback] = useState(false);

  // Trip & planner state
  const [origin, setOrigin] = useState<RouteEndpoint | null>(null);
  const [destination, setDestination] = useState<RouteEndpoint | null>(null);
  const [conditions, setConditions] = useState<ConditionId[]>([]);
  const [selectedDayOfWeek, setSelectedDayOfWeek] = useState<number | null>(null);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const [autoLiveRain, setAutoLiveRain] = useState<boolean>(() => loadAutoLiveRain());
  const [liveContext, setLiveContext] = useState<LiveContext | null>(() => loadCachedLiveContext());
  const [liveContextLoading, setLiveContextLoading] = useState(false);
  const [enabledModes, setEnabledModes] = useState<Set<FilterableTransitMode>>(
    () => new Set<FilterableTransitMode>(TRANSIT_FILTER_MODES),
  );
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);
  const [detailRouteId, setDetailRouteId] = useState<string | null>(null);
  const [pinDropTarget, setPinDropTarget] = useState<'origin' | 'destination' | null>(null);

  // Chrome & modal state
  const [viewMode, setViewMode] = useState<'home' | 'map'>('home');
  const [isMorphing, setIsMorphing] = useState(false);
  const logoRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const capsuleRef = useRef<HTMLDivElement | null>(null);
  const flipSnapshotRef = useRef<{
    logo?: DOMRect;
    title?: DOMRect;
    capsule?: DOMRect;
  } | null>(null);
  const morphTimerRef = useRef<number | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [mobileSearchFocus, setMobileSearchFocus] = useState<'origin' | 'destination' | null>(null);
  const [sheetSnap, setSheetSnap] = useState<SheetSnap>('collapsed');
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportRoute, setReportRoute] = useState<RouteOption | null>(null);
  const [searchCloseSignal, setSearchCloseSignal] = useState(0);

  // GPS, offline & toast feedback
  const [gpsStatus, setGpsStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const toastTimerRef = useRef<number | null>(null);
  const dragStartYRef = useRef<number | null>(null);
  const dragMovedRef = useRef(false);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (morphTimerRef.current) window.clearTimeout(morphTimerRef.current);
    };
  }, []);

  const transitionViewMode = useCallback(
    (next: 'home' | 'map', after?: () => void) => {
      if (next === viewMode) {
        after?.();
        return;
      }
      const reduced =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduced) {
        flipSnapshotRef.current = {
          logo: logoRef.current?.getBoundingClientRect(),
          title: titleRef.current?.getBoundingClientRect(),
          capsule: capsuleRef.current?.getBoundingClientRect(),
        };
        setIsMorphing(true);
      } else {
        flipSnapshotRef.current = null;
      }
      after?.();
      setViewMode(next);
    },
    [viewMode],
  );

  // GPU-only FLIP glide (translate3d + scale, transform-origin: top left) across Home <-> Map
  useLayoutEffect(() => {
    const snap = flipSnapshotRef.current;
    flipSnapshotRef.current = null;
    if (!snap) return;

    const pairs: Array<{ el: HTMLElement | null; first?: DOMRect; uniform?: boolean }> = [
      { el: logoRef.current, first: snap.logo, uniform: true },
      { el: titleRef.current, first: snap.title, uniform: true },
      { el: capsuleRef.current, first: snap.capsule, uniform: false },
    ];

    const active: HTMLElement[] = [];
    for (const { el, first, uniform } of pairs) {
      if (!el || !first || first.width === 0 || first.height === 0) continue;
      const last = el.getBoundingClientRect();
      if (last.width === 0 || last.height === 0) continue;
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      const sx = uniform ? first.height / last.height : first.width / last.width;
      const sy = first.height / last.height;
      el.style.transformOrigin = 'top left';
      el.style.willChange = 'transform';
      el.style.transition = 'none';
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
      active.push(el);
    }

    if (active.length === 0) {
      setIsMorphing(false);
      return;
    }

    // Force single synchronous layout commit so inverted transforms register before animating
    void document.body.offsetHeight;

    for (const el of active) {
      el.style.transition = 'transform 500ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.transform = 'none';
    }

    if (morphTimerRef.current) window.clearTimeout(morphTimerRef.current);
    morphTimerRef.current = window.setTimeout(() => {
      for (const el of active) {
        el.style.transform = '';
        el.style.transition = '';
        el.style.willChange = '';
        el.style.transformOrigin = '';
      }
      setIsMorphing(false);
      morphTimerRef.current = null;
    }, 540);
  }, [viewMode]);

  const handleGoHome = useCallback(() => {
    transitionViewMode('home', () => {
      setDetailRouteId(null);
      setPinDropTarget(null);
      setMobileSearchOpen(false);
      setSearchCloseSignal((n) => n + 1);
      if (isDesktop && !panelOpen) setPanelOpen(true);
    });
  }, [transitionViewMode, isDesktop, panelOpen]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOffline(false);
      setBackendStatus('checking');
    };
    const handleOffline = () => {
      setIsOffline(true);
      setBackendStatus('offline');
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Probe `/api/health` on mount and when returning online; hydrate report count & canonical network
  useEffect(() => {
    if (isOffline) {
      setBackendStatus('offline');
      setReportCount(loadMistakeReports().length);
      setReportCountSource('local');
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    void (async () => {
      try {
        const health = await fetchHealth(controller.signal);
        if (cancelled) return;
        setBackendStatus('connected');
        setReportCount(health.reportCount);
        setReportCountSource('server');

        // Quiet background refresh from single-source-of-truth Rust server
        try {
          const network = await fetchNetwork(controller.signal);
          if (!cancelled && network.lines.length > 0 && network.stops.length > 0) {
            setNetworkLines(network.lines);
            setNetworkStops(network.stops);
          }
        } catch {
          // Bundled canonical JSON stays active if refresh fails
        }
      } catch (err) {
        if (cancelled || (err instanceof ApiClientError && err.isAborted)) return;
        setBackendStatus('offline');
        setReportCount(loadMistakeReports().length);
        setReportCountSource('local');
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isOffline]);

  const handleBackendReachability = useCallback((reachable: boolean) => {
    if (reachable) {
      setBackendStatus('connected');
      void fetchReportCount()
        .then((res) => {
          setReportCount(res.totalCount);
          setReportCountSource('server');
        })
        .catch(() => {
          // Ignore transient count refresh failure
        });
    } else {
      setBackendStatus('offline');
      setReportCount(loadMistakeReports().length);
      setReportCountSource('local');
    }
  }, []);

  const handleServerUnreachable = useCallback(() => {
    handleBackendReachability(false);
  }, [handleBackendReachability]);

  const isBackendOffline = backendStatus === 'offline';

  const origPreferredKota = useMemo(
    () => resolvePreferredKota(origin, networkStops),
    [origin, networkStops],
  );
  const destPreferredKota = useMemo(
    () => resolvePreferredKota(destination, networkStops),
    [destination, networkStops],
  );
  const routeKecamatanIds = useMemo(() => {
    if (!origin || !destination) return undefined;
    const ids: string[] = [];
    const pushUnique = (id: string) => {
      if (!ids.includes(id)) ids.push(id);
    };
    pushUnique(nearestKecamatan(origin.coord[1], origin.coord[0], origPreferredKota).id);
    const midLat = (origin.coord[1] + destination.coord[1]) / 2;
    const midLng = (origin.coord[0] + destination.coord[0]) / 2;
    pushUnique(nearestKecamatan(midLat, midLng).id);
    pushUnique(nearestKecamatan(destination.coord[1], destination.coord[0], destPreferredKota).id);
    return ids;
  }, [origin, destination, origPreferredKota, destPreferredKota]);

  const routeKecamatanKey = routeKecamatanIds ? routeKecamatanIds.join(',') : '';

  // Fetch free live BMKG weather + PetaBencana flood context on mount & every 15 min
  const handleRefreshLiveContext = useCallback(() => {
    setLiveContextLoading(true);
    void fetchLiveContext({
      force: true,
      ...(origin && destination
        ? {
            origLat: origin.coord[1],
            origLng: origin.coord[0],
            destLat: destination.coord[1],
            destLng: destination.coord[0],
            kecamatanIds: routeKecamatanIds,
          }
        : {}),
    })
      .then((ctx) => {
        setLiveContext(ctx);
      })
      .finally(() => {
        setLiveContextLoading(false);
      });
  }, [origin, destination, routeKecamatanIds]);

  useEffect(() => {
    if (isOffline) return;
    const controller = new AbortController();
    let cancelled = false;

    const loadCtx = (force: boolean) => {
      setLiveContextLoading(true);
      void fetchLiveContext({ signal: controller.signal, force })
        .then((ctx) => {
          if (!cancelled) setLiveContext(ctx);
        })
        .finally(() => {
          if (!cancelled) setLiveContextLoading(false);
        });
    };

    loadCtx(false);
    const interval = window.setInterval(() => loadCtx(true), LIVE_CONTEXT_TTL_MS);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(interval);
    };
  }, [isOffline]);

  // On-demand exact kecamatan weather refresh when origin & destination pins change (cached per ADM4)
  const routeEndpointsRef = useRef<{ origin: RouteEndpoint | null; destination: RouteEndpoint | null; kecIds: string[] | undefined }>({
    origin,
    destination,
    kecIds: routeKecamatanIds,
  });
  routeEndpointsRef.current = { origin, destination, kecIds: routeKecamatanIds };

  const origLngVal = origin?.coord?.[0];
  const origLatVal = origin?.coord?.[1];
  const destLngVal = destination?.coord?.[0];
  const destLatVal = destination?.coord?.[1];

  useEffect(() => {
    if (isOffline || origLatVal === undefined || origLngVal === undefined || destLatVal === undefined || destLngVal === undefined) {
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLiveContextLoading(true);
      void fetchLiveContext({
        signal: controller.signal,
        origLat: origLatVal,
        origLng: origLngVal,
        destLat: destLatVal,
        destLng: destLngVal,
        kecamatanIds: routeEndpointsRef.current.kecIds,
      })
        .then((ctx) => {
          if (!cancelled) setLiveContext(ctx);
        })
        .finally(() => {
          if (!cancelled) setLiveContextLoading(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isOffline, origLngVal, origLatVal, destLngVal, destLatVal, routeKecamatanKey]);

  const handleToggleAutoLiveRain = useCallback((next: boolean) => {
    setAutoLiveRain(next);
    setSelectedRouteId(null);
    try {
      window.localStorage.setItem(AUTO_LIVE_RAIN_STORAGE_KEY, String(next));
    } catch {
      // Ignore private-mode storage errors
    }
  }, []);

  const handleChangeDepartureSlot = useCallback(
    (next: { dayOfWeek: number | null; hour: number | null }) => {
      setSelectedDayOfWeek(next.dayOfWeek);
      setSelectedHour(next.hour);
      setSelectedRouteId(null);
    },
    [],
  );

  // Cancel pin drop or mobile search overlay on Escape
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (prefsOpen || tutorialOpen || reportOpen) return;
      if (mobileSearchOpen) {
        setMobileSearchOpen(false);
      } else if (pinDropTarget) {
        setPinDropTarget(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [prefsOpen, tutorialOpen, reportOpen, mobileSearchOpen, pinDropTarget]);

  const handleChangeLang = useCallback((next: Lang) => {
    setLangState(next);
    setLanguage(next);
  }, []);

  // Live route computation: Rust `/api/route` first with AbortController, honest offline fallback
  const sameEndpoint = Boolean(
    origin && destination && haversineMeters(origin.coord, destination.coord) < 40,
  );
  const liveRainAvailable = Boolean(autoLiveRain && liveContext?.weather?.available);
  const liveRainFlag = liveRainAvailable ? Boolean(liveContext?.weather?.isRaining) : undefined;
  const liveHeavyRainFlag = liveRainAvailable ? Boolean(liveContext?.weather?.isHeavyRain) : undefined;
  const activeFloodZones = useMemo(
    () => (liveContext?.floods?.available ? liveContext.floods.zones : []),
    [liveContext],
  );
  const floodZonesKey = useMemo(
    () => activeFloodZones.map((z) => `${z.id}:${z.severity}`).join('|'),
    [activeFloodZones],
  );
  const activeRegions = liveContext?.regions;
  const activeKecamatanWeather = liveContext?.kecamatanWeather;
  const activeAlerts = useMemo(
    () => (Array.isArray(liveContext?.alerts) ? filterDkiAlerts(liveContext.alerts) : []),
    [liveContext],
  );
  const regionsKey = useMemo(() => {
    if (!activeRegions) return '';
    return Object.entries(activeRegions)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([id, r]) =>
          `${id}:${r.isRaining ? 1 : 0}:${r.isHeavyRain ? 1 : 0}:${r.weatherCode ?? ''}:${r.observedAt ?? ''}`,
      )
      .join('|');
  }, [activeRegions]);
  const kecamatanWeatherKey = useMemo(() => {
    if (!activeKecamatanWeather) return '';
    return Object.entries(activeKecamatanWeather)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([id, r]) =>
          `${id}:${r.isRaining ? 1 : 0}:${r.isHeavyRain ? 1 : 0}:${r.weatherCode ?? ''}:${r.observedAt ?? ''}`,
      )
      .join('|');
  }, [activeKecamatanWeather]);
  const alertsKey = useMemo(
    () => activeAlerts.map((a) => `${a.id}:${a.severity}:${a.kecamatan.join(',')}`).join('|'),
    [activeAlerts],
  );

  const livePayloadRef = useRef({
    floodZones: activeFloodZones,
    regions: activeRegions,
    kecamatanWeather: activeKecamatanWeather,
    alerts: activeAlerts,
  });
  livePayloadRef.current = {
    floodZones: activeFloodZones,
    regions: activeRegions,
    kecamatanWeather: activeKecamatanWeather,
    alerts: activeAlerts,
  };

  useEffect(() => {
    const curOrigin = routeEndpointsRef.current.origin;
    const curDest = routeEndpointsRef.current.destination;
    if (!curOrigin || !curDest || sameEndpoint) {
      setRouteResponse(null);
      setRouteErrorKind('none');
      setRouteLoading(false);
      setRouteUsingFallback(false);
      return;
    }

    const live = livePayloadRef.current;
    const request: RouteRequest = {
      origin: curOrigin,
      destination: curDest,
      preferences,
      conditions,
      ...(selectedDayOfWeek !== null && selectedHour !== null
        ? { dayOfWeek: selectedDayOfWeek, departureHour: selectedHour }
        : {}),
      useLiveContext: autoLiveRain,
      ...(liveRainAvailable
        ? { liveRain: liveRainFlag, liveHeavyRain: liveHeavyRainFlag }
        : {}),
      ...(live.floodZones.length > 0 ? { floodZones: live.floodZones } : {}),
      ...(live.regions && Object.keys(live.regions).length > 0
        ? { regions: live.regions }
        : {}),
      ...(live.kecamatanWeather && Object.keys(live.kecamatanWeather).length > 0
        ? { kecamatanWeather: live.kecamatanWeather }
        : {}),
      ...(live.alerts.length > 0 ? { alerts: live.alerts } : {}),
    };

    const runLocalFallback = () => {
      try {
        const localResponse = routeTrip(request);
        setRouteResponse(localResponse);
        setRouteErrorKind('none');
        setRouteUsingFallback(true);
      } catch {
        setRouteResponse(null);
        setRouteErrorKind('generic');
        setRouteUsingFallback(true);
      }
    };

    if (isOffline || isBackendOffline) {
      setRouteLoading(false);
      runLocalFallback();
      return;
    }

    const controller = new AbortController();
    setRouteLoading(true);
    setRouteErrorKind('none');

    void (async () => {
      try {
        const response = await routeTripApi(request, controller.signal);
        if (controller.signal.aborted) return;
        setRouteResponse(response);
        setRouteErrorKind('none');
        setRouteUsingFallback(false);
        setBackendStatus('connected');
      } catch (err) {
        if (controller.signal.aborted || (err instanceof ApiClientError && err.isAborted)) {
          return;
        }
        if (
          err instanceof ApiClientError &&
          !err.isNetworkError &&
          (err.status === 422 || err.code.toLowerCase().includes('jakarta'))
        ) {
          setRouteResponse(null);
          setRouteErrorKind('outOfJakarta');
          setRouteUsingFallback(false);
          setBackendStatus('connected');
          return;
        }
        if (err instanceof ApiClientError && !err.isNetworkError && err.status === 400) {
          setRouteResponse(null);
          setRouteErrorKind('generic');
          setRouteUsingFallback(false);
          setBackendStatus('connected');
          return;
        }
        setBackendStatus('offline');
        setReportCount(loadMistakeReports().length);
        setReportCountSource('local');
        runLocalFallback();
      } finally {
        if (!controller.signal.aborted) {
          setRouteLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    origLngVal,
    origLatVal,
    destLngVal,
    destLatVal,
    origin?.label,
    destination?.label,
    sameEndpoint,
    preferences,
    conditions,
    selectedDayOfWeek,
    selectedHour,
    autoLiveRain,
    liveRainAvailable,
    liveRainFlag,
    liveHeavyRainFlag,
    floodZonesKey,
    regionsKey,
    kecamatanWeatherKey,
    alertsKey,
    isOffline,
    isBackendOffline,
  ]);

  const routeFailed = routeErrorKind === 'generic';
  const routeOutOfJakarta = routeErrorKind === 'outOfJakarta';

  // Keep selectedRoute synced with latest re-ranked results
  const activeRoute = useMemo(() => {
    if (!routeResponse || routeResponse.routes.length === 0) return null;
    if (detailRouteId) {
      const found = routeResponse.routes.find((r) => r.id === detailRouteId);
      if (found) return found;
    }
    if (selectedRouteId) {
      const found = routeResponse.routes.find((r) => r.id === selectedRouteId);
      if (found) return found;
    }
    return routeResponse.routes[0];
  }, [routeResponse, detailRouteId, selectedRouteId]);

  const detailRoute = useMemo(() => {
    if (!detailRouteId || !routeResponse) return null;
    return routeResponse.routes.find((r) => r.id === detailRouteId) ?? routeResponse.routes[0] ?? null;
  }, [detailRouteId, routeResponse]);

  // Persist valid trip pairs into recent trips
  useEffect(() => {
    if (origin && destination && !sameEndpoint && routeResponse) {
      setRecentTrips(saveRecentTrip(origin, destination));
    }
    // Only record when endpoints change, not on every condition/pref tweak
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin?.label, origin?.coord?.[0], origin?.coord?.[1], destination?.label, destination?.coord?.[0], destination?.coord?.[1]]);

  const handleToggleMode = useCallback((mode: FilterableTransitMode) => {
    setEnabledModes((prev) => {
      const next = new Set(prev);
      if (next.has(mode)) {
        // Keep at least one mode visible so toggling never feels broken
        if (next.size > 1) next.delete(mode);
      } else {
        next.add(mode);
      }
      return next;
    });
  }, []);

  const handleToggleCondition = useCallback((id: ConditionId) => {
    setConditions((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
    setSelectedRouteId(null);
  }, []);

  const handleClearConditions = useCallback(() => {
    setConditions([]);
    setSelectedRouteId(null);
  }, []);

  const handleUpdatePreferences = useCallback(
    (updater: (prev: Preferences) => Preferences) => {
      setPreferences((prev) => {
        const next = updater(prev);
        savePreferences(next);
        return next;
      });
      setSelectedRouteId(null);
    },
    [],
  );

  const handleResetPreferences = useCallback(() => {
    const defaults = resetPreferences();
    setPreferences(defaults);
    setSelectedRouteId(null);
  }, []);

  const handleSaveAndClosePrefs = useCallback(() => {
    setPreferences((current) => {
      savePreferences(current);
      return current;
    });
    setPrefsOpen(false);
    showToast(t('preferences.savedToast'));
  }, [showToast, t]);

  // Modal mutual exclusion + stable memoized callbacks
  const handleOpenPreferences = useCallback(() => {
    setTutorialOpen(false);
    setReportOpen(false);
    setMobileSearchOpen(false);
    setPrefsOpen(true);
  }, []);

  const handleClosePreferences = useCallback(() => {
    setPrefsOpen(false);
  }, []);

  const handleOpenTutorial = useCallback(() => {
    setPrefsOpen(false);
    setReportOpen(false);
    setMobileSearchOpen(false);
    setTutorialOpen(true);
  }, []);

  const handleCloseTutorial = useCallback(() => {
    setTutorialOpen(false);
  }, []);

  const applyTrip = useCallback(
    (nextOrigin: RouteEndpoint, nextDestination: RouteEndpoint) => {
      setOrigin(nextOrigin);
      setDestination(nextDestination);
      setDetailRouteId(null);
      setSelectedRouteId(null);
      setPinDropTarget(null);
      setMobileSearchOpen(false);
      setSearchCloseSignal((n) => n + 1);
      if (!isDesktop) setSheetSnap('half');
      if (isDesktop && !panelOpen) setPanelOpen(true);
    },
    [isDesktop, panelOpen],
  );

  const handleSwapEndpoints = useCallback(() => {
    setOrigin(destination);
    setDestination(origin);
    setDetailRouteId(null);
    setSelectedRouteId(null);
    setSearchCloseSignal((n) => n + 1);
  }, [origin, destination]);

  const handleStartPinDrop = useCallback(
    (target: 'origin' | 'destination' | null) => {
      const apply = () => {
        setPinDropTarget(target);
        if (target) {
          setMobileSearchOpen(false);
          setSearchCloseSignal((n) => n + 1);
          if (!isDesktop) setSheetSnap('collapsed');
        }
      };
      if (target && viewMode === 'home') {
        transitionViewMode('map', apply);
      } else {
        apply();
      }
    },
    [isDesktop, viewMode, transitionViewMode],
  );

  const handleMapPick = useCallback(
    (coord: Coord) => {
      if (!pinDropTarget) return;
      const endpoint: RouteEndpoint = {
        label:
          pinDropTarget === 'origin'
            ? t('search.pinOriginLabel')
            : t('search.pinDestinationLabel'),
        coord,
        isPinDrop: true,
      };
      if (pinDropTarget === 'origin') {
        setOrigin(endpoint);
        if (!destination && !isDesktop) setSheetSnap('collapsed');
        else if (destination && !isDesktop) setSheetSnap('half');
      } else {
        setDestination(endpoint);
        if (origin && !isDesktop) setSheetSnap('half');
      }
      setDetailRouteId(null);
      setSelectedRouteId(null);
      setPinDropTarget(null);
    },
    [pinDropTarget, origin, destination, isDesktop, t],
  );

  const handleSelectStopEndpoint = useCallback(
    (stop: Stop, target: 'origin' | 'destination') => {
      const endpoint: RouteEndpoint = {
        label: stop.name,
        coord: stop.coord,
      };
      if (target === 'origin') setOrigin(endpoint);
      else setDestination(endpoint);
      setDetailRouteId(null);
      setSelectedRouteId(null);
      setPinDropTarget(null);
      setSearchCloseSignal((n) => n + 1);
      if (isDesktop && !panelOpen) setPanelOpen(true);
      if (!isDesktop && ((target === 'origin' && destination) || (target === 'destination' && origin))) {
        setSheetSnap('half');
      }
    },
    [isDesktop, panelOpen, origin, destination],
  );

  const handleUseGps = useCallback(
    (target: 'origin' | 'destination') => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        setGpsStatus('error');
        const msg = t('errors.gpsUnsupported');
        setGpsError(msg);
        showToast(msg);
        return;
      }

      setGpsStatus('loading');
      setGpsError(null);

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const endpoint: RouteEndpoint = {
            label: t('search.myLocationLabel'),
            coord: [pos.coords.longitude, pos.coords.latitude],
            isPinDrop: true,
          };
          setGpsStatus('idle');
          setGpsError(null);
          if (target === 'origin') setOrigin(endpoint);
          else setDestination(endpoint);
          setDetailRouteId(null);
          setSelectedRouteId(null);
          if (isDesktop && !panelOpen) setPanelOpen(true);
          if (!isDesktop && ((target === 'origin' && destination) || (target === 'destination' && origin))) {
            setSheetSnap('half');
          }
        },
        (err) => {
          setGpsStatus('error');
          const msg =
            err.code === err.PERMISSION_DENIED
              ? t('errors.gpsDenied')
              : err.code === err.TIMEOUT
                ? t('errors.gpsTimeout')
                : t('errors.gpsUnavailable');
          setGpsError(msg);
          showToast(msg);
        },
        { enableHighAccuracy: true, timeout: 9000, maximumAge: 30000 },
      );
    },
    [t, showToast, isDesktop, panelOpen, origin, destination],
  );

  const handleOpenReport = useCallback((route: RouteOption | null) => {
    setPrefsOpen(false);
    setTutorialOpen(false);
    setMobileSearchOpen(false);
    setReportRoute(route);
    setReportOpen(true);
  }, []);

  const handleCloseReport = useCallback(() => {
    setReportOpen(false);
  }, []);

  const handleReportSubmitted = useCallback(
    (info: { source: 'server' | 'local'; count: number }) => {
      setReportCount(info.count);
      setReportCountSource(info.source);
    },
    [],
  );

  const handleClearRecent = useCallback(() => {
    clearRecentTrips();
    setRecentTrips([]);
  }, []);

  const handleSelectRoute = useCallback(
    (route: RouteOption) => {
      setSelectedRouteId(route.id);
      setDetailRouteId(route.id);
      setSearchCloseSignal((n) => n + 1);
      if (!isDesktop && sheetSnap === 'collapsed') setSheetSnap('half');
    },
    [isDesktop, sheetSnap],
  );

  // Sheet dimensions for mobile (<1024px): clean stop right below DipML + ConditionChips when collapsed (zero sliced cards!)
  const sheetHeights = useMemo(() => {
    const collapsed = 176;
    const half = Math.max(320, Math.min(Math.round(viewportH * 0.5), viewportH - 180));
    const expanded = Math.max(360, viewportH - 86);
    return { collapsed, half, expanded };
  }, [viewportH]);

  const currentSheetHeight = sheetHeights[sheetSnap];

  const cycleSheetSnap = useCallback(() => {
    setSheetSnap((prev) => {
      if (prev === 'collapsed') return 'half';
      if (prev === 'half') return 'expanded';
      return 'collapsed';
    });
  }, []);

  const handleSheetPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragStartYRef.current = e.clientY;
    dragMovedRef.current = false;
  };

  const handleSheetPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null) return;
    const deltaY = e.clientY - dragStartYRef.current;
    dragStartYRef.current = null;
    if (Math.abs(deltaY) < 28) {
      cycleSheetSnap();
      return;
    }
    dragMovedRef.current = true;
    if (deltaY < -36) {
      setSheetSnap((prev) => (prev === 'collapsed' ? 'half' : 'expanded'));
    } else if (deltaY > 36) {
      setSheetSnap((prev) => (prev === 'expanded' ? 'half' : 'collapsed'));
    }
  };

  const customPrefs = arePrefsCustom(preferences);
  const reportSummary = buildRouteSummaryText(reportRoute, origin, destination);

  // Shared planner content (idle quick trips / route list / route detail)
  const renderPlannerResults = () => {
    if (detailRoute && routeResponse && origin && destination) {
      return (
        <RouteDetail
          route={detailRoute}
          originLabel={origin.label}
          destinationLabel={destination.label}
          conflictNotes={routeResponse.conflictNotes}
          isAfterHours={routeResponse.isAfterHours}
          lang={lang}
          onBack={() => setDetailRouteId(null)}
          onOpenReport={(route) => handleOpenReport(route)}
          onToast={showToast}
          liveContext={liveContext}
          liveContextLoading={liveContextLoading}
          autoLiveRain={autoLiveRain}
          onToggleAutoLiveRain={handleToggleAutoLiveRain}
          onRefreshLiveContext={handleRefreshLiveContext}
          origin={origin}
          destination={destination}
          origPreferredKota={origPreferredKota}
          destPreferredKota={destPreferredKota}
          departureHour={selectedHour}
          weatherPaused={!isDesktop && sheetSnap === 'collapsed'}
        />
      );
    }

    if (sameEndpoint) {
      return (
        <div
          role="alert"
          className="rounded-[12px] border border-warn/25 bg-warn-bg px-3.5 py-3 text-[12.5px] font-medium leading-snug text-warn"
        >
          {t('errors.sameOriginDestination')}
        </div>
      );
    }

    if (routeOutOfJakarta) {
      return (
        <div
          role="alert"
          className="rounded-[12px] border border-warn/25 bg-warn-bg px-3.5 py-3 text-[12.5px] font-medium leading-snug text-warn"
        >
          {t('errors.outOfJakarta')}
        </div>
      );
    }

    if (routeFailed) {
      return (
        <div
          role="alert"
          className="rounded-[12px] border border-danger/25 bg-danger-bg px-3.5 py-3 text-[12.5px] font-medium leading-snug text-danger"
        >
          {t('errors.routeError')}
        </div>
      );
    }

    if (routeResponse) {
      return (
        <div className="flex flex-col gap-2.5">
          {routeUsingFallback && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-[10px] border border-warn/25 bg-warn-bg px-3 py-2 text-[12px] font-medium text-warn"
            >
              <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('errors.serverOfflineFallback')}</span>
            </div>
          )}
          <div className={routeLoading ? 'opacity-70 transition-opacity duration-150' : undefined}>
            <RouteList
              response={routeResponse}
              lang={lang}
              selectedRouteId={activeRoute?.id ?? null}
              onSelectRoute={handleSelectRoute}
            />
          </div>
        </div>
      );
    }

    // Idle state: quick routes removed — show only recent trips when present
    if (recentTrips.length === 0) return null;

    return (
      <section aria-labelledby="recent-trips-heading" className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2
            id="recent-trips-heading"
            className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted"
          >
            {t('search.recentTrips')}
          </h2>
          <button
            type="button"
            onClick={handleClearRecent}
            className="text-[11.5px] font-semibold text-muted hover:text-ink"
          >
            {t('search.clearRecent')}
          </button>
        </div>
        <div className="flex flex-col gap-1">
          {recentTrips.slice(0, 3).map((trip) => (
            <button
              key={trip.id}
              type="button"
              onClick={() => applyTrip(trip.origin, trip.destination)}
              className="flex min-h-[44px] w-full items-center gap-2 rounded-[10px] border border-line bg-card px-3 py-2 text-left text-[12.5px] font-medium text-ink transition-colors hover:bg-surface/60"
            >
              <Clock className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
              <span className="truncate">
                {trip.origin.label} → {trip.destination.label}
              </span>
            </button>
          ))}
        </div>
      </section>
    );
  };

  const renderPanelFooter = () => (
    <footer className="mt-3 flex flex-col gap-1 border-t border-line pt-2.5 text-[11.5px] leading-snug text-muted">
      <p>{t('common.estimateDisclaimer')}</p>
      {reportCount > 0 && (
        <span className="tabular-nums text-[11px] font-medium text-muted">
          {reportCountSource === 'server'
            ? t('report.serverReportsCount', { count: reportCount })
            : t('report.localReportsCount', { count: reportCount })}
        </span>
      )}
    </footer>
  );

  const hasBothEndpoints = Boolean(origin && destination);
  const isHome = viewMode === 'home';
  const plannerResultsNode = renderPlannerResults();

  return (
    <div
      data-morphing={isMorphing ? 'true' : undefined}
      className="relative h-[100dvh] w-full overflow-hidden bg-paper text-ink"
    >
      {/* Skip link for keyboard accessibility */}
      <a href="#planner-main" className="skip-link inline-flex min-h-[44px] items-center">
        {t('search.sectionTitle')}
      </a>

      {/* Full-bleed interactive Jakarta transit map (stays mounted behind Home veil for 0ms cold start) */}
      <div
        className="absolute inset-0 origin-center transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
        style={{
          transform: isHome ? 'scale(1.04)' : 'scale(1)',
          willChange: isMorphing ? 'transform' : undefined,
        }}
      >
        <TransitMap
          lines={networkLines}
          stops={networkStops}
          origin={origin}
          destination={destination}
          selectedRoute={activeRoute}
          enabledModes={enabledModes}
          onToggleMode={handleToggleMode}
          pinDropTarget={pinDropTarget}
          onMapPick={handleMapPick}
          onSelectStopEndpoint={handleSelectStopEndpoint}
          onGpsLocate={() => handleUseGps(origin ? 'destination' : 'origin')}
          gpsStatus={gpsStatus}
          leftInsetPx={isDesktop && panelOpen && !isHome ? 452 : 0}
          bottomInsetPx={isDesktop || !hasBothEndpoints || isHome ? 0 : currentSheetHeight}
          floodZones={activeFloodZones}
          homeMode={isHome}
        />
      </div>

      {/* Calm frosted linen-harbour veil: static blur when idle on Home, opacity-only fade mid-morph for zero mobile lag */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-[5] transition-opacity duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
        style={{
          opacity: isHome ? 1 : 0,
          backdropFilter: isHome && !isMorphing ? 'blur(5px)' : 'none',
          WebkitBackdropFilter: isHome && !isMorphing ? 'blur(5px)' : 'none',
          background:
            'radial-gradient(circle at 50% 42%, rgba(243, 241, 236, 0.84) 0%, rgba(243, 241, 236, 0.88) 55%, rgba(243, 241, 236, 0.93) 100%)',
        }}
      />

      {/* ==================== CALM ARRIVAL HOME SCREEN ==================== */}
      {isHome && (
        <div
          id="planner-main"
          className="fixed inset-0 z-20 flex flex-col justify-between px-3"
          style={{
            paddingTop: 'max(20px, var(--safe-top))',
            paddingBottom: 'max(20px, var(--safe-bottom))',
          }}
        >
          <main className="mx-auto flex w-full max-w-[404px] flex-1 flex-col items-center justify-center gap-5 pb-4">
            <div className="flex flex-col items-center gap-3">
              <div ref={logoRef} className="inline-flex">
                <DipBrandMark size={60} />
              </div>
              <h1
                ref={titleRef}
                className="w-fit text-[32px] font-bold leading-none tracking-[-0.03em] text-ink"
              >
                {t('brand.name')}
              </h1>
            </div>

            <div className="relative z-30 w-full overflow-visible">
              <SearchBar
                variant="home"
                capsuleRef={capsuleRef}
                origin={origin}
                destination={destination}
                recentTrips={recentTrips}
                pinDropTarget={pinDropTarget}
                gpsStatus={gpsStatus}
                gpsError={gpsError}
                onSelectOrigin={(ep) => {
                  if (ep && destination) {
                    transitionViewMode('map', () => {
                      setOrigin(ep);
                      setDetailRouteId(null);
                      if (!isDesktop) setSheetSnap('half');
                    });
                  } else {
                    setOrigin(ep);
                    setDetailRouteId(null);
                  }
                }}
                onSelectDestination={(ep) => {
                  if (ep && origin) {
                    transitionViewMode('map', () => {
                      setDestination(ep);
                      setDetailRouteId(null);
                      if (!isDesktop) setSheetSnap('half');
                    });
                  } else {
                    setDestination(ep);
                    setDetailRouteId(null);
                  }
                }}
                onSwap={handleSwapEndpoints}
                onSelectRecentTrip={(trip) => {
                  transitionViewMode('map', () => {
                    applyTrip(trip.origin, trip.destination);
                  });
                }}
                onClearRecentTrips={handleClearRecent}
                onUseGps={handleUseGps}
                onStartPinDrop={handleStartPinDrop}
                closeSignal={searchCloseSignal}
                useServerSearch={backendStatus === 'connected'}
                onServerUnreachable={handleServerUnreachable}
              />
            </div>

            <button
              type="button"
              onClick={() => transitionViewMode('map')}
              aria-label={t('home.exploreMapAria')}
              className="relative z-10 inline-flex min-h-[44px] items-center gap-2 rounded-full bg-ink px-5 text-[14px] font-semibold text-card transition-all duration-150 hover:bg-ink/90 active:scale-[0.98]"
              style={{ boxShadow: 'var(--shadow-float)' }}
            >
              <MapIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t('home.exploreMap')}</span>
            </button>
          </main>

          <div className="relative z-10 flex justify-center">
            <TopControls
              lang={lang}
              onChangeLang={handleChangeLang}
              onOpenPreferences={handleOpenPreferences}
              onOpenTutorial={handleOpenTutorial}
              onOpenReport={() => handleOpenReport(activeRoute)}
              hasCustomPreferences={customPrefs}
              variant="home"
            />
          </div>
        </div>
      )}

      {/* Offline status pill (hidden on calm Home screen) */}
      {isOffline && !isHome && (
        <div
          role="status"
          className="fixed left-1/2 top-[174px] z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-warn/30 bg-warn-bg px-3.5 py-1.5 text-[12px] font-semibold text-warn lg:top-4"
          style={{ boxShadow: 'var(--shadow-float)' }}
        >
          <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t('errors.offlineNote')}</span>
        </div>
      )}

      {/* ==================== DESKTOP (>=1024px) ==================== */}
      {!isHome && isDesktop && (
        <>
          {/* Top-right floating utility bar */}
          <div className="dip-map-chrome-enter fixed right-3.5 top-4 z-20">
            <TopControls
              lang={lang}
              onChangeLang={handleChangeLang}
              onOpenPreferences={handleOpenPreferences}
              onOpenTutorial={handleOpenTutorial}
              onOpenReport={() => handleOpenReport(activeRoute)}
              hasCustomPreferences={customPrefs}
              variant="desktop"
            />
          </div>

          {/* Left floating planner panel OR collapsed pill */}
          <AnimatePresence mode="wait">
            {panelOpen ? (
              <motion.aside
                key="desktop-panel"
                id="planner-main"
                aria-label={t('search.sectionTitle')}
                initial={false}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -16 }}
                transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                className="fixed left-4 top-4 z-20 flex max-h-[calc(100dvh-32px)] w-[436px] flex-col overflow-hidden rounded-[16px] border border-line bg-card/96 backdrop-blur-md"
                style={{ boxShadow: 'var(--shadow-panel)' }}
              >
                {/* Brand Header — click logo/wordmark to glide back Home */}
                <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-3">
                  <button
                    type="button"
                    onClick={handleGoHome}
                    aria-label={t('nav.backToHome')}
                    title={t('nav.backToHome')}
                    className="flex min-w-0 items-center gap-2.5 rounded-[10px] py-0.5 pr-1 text-left transition-opacity hover:opacity-80"
                  >
                    <div ref={logoRef} className="inline-flex shrink-0">
                      <DipBrandMark size={30} />
                    </div>
                    <div className="min-w-0">
                      <h1
                        ref={titleRef}
                        className="m-0 w-fit text-[18px] font-bold leading-none tracking-[-0.025em] text-ink"
                      >
                        {t('brand.name')}
                      </h1>
                      <p className="dip-map-chrome-enter m-0 mt-1 truncate text-[12px] font-medium text-muted">
                        {t('brand.tagline')}
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPanelOpen(false)}
                    aria-label={t('nav.collapsePanel')}
                    title={t('nav.collapsePanel')}
                    className="dip-map-chrome-enter inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-line bg-paper text-muted transition-colors hover:bg-surface hover:text-ink"
                  >
                    <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
                  </button>
                </header>

                {/* Scrollable planner interior */}
                <div className="scroll-subtle min-h-0 flex-1 overflow-y-auto px-4 py-3">
                  <div className="flex flex-col gap-3">
                    <SearchBar
                      capsuleRef={capsuleRef}
                      origin={origin}
                      destination={destination}
                      recentTrips={recentTrips}
                      pinDropTarget={pinDropTarget}
                      gpsStatus={gpsStatus}
                      gpsError={gpsError}
                      onSelectOrigin={(ep) => {
                        setOrigin(ep);
                        setDetailRouteId(null);
                      }}
                      onSelectDestination={(ep) => {
                        setDestination(ep);
                        setDetailRouteId(null);
                      }}
                      onSwap={handleSwapEndpoints}
                      onSelectRecentTrip={(trip) => applyTrip(trip.origin, trip.destination)}
                      onClearRecentTrips={handleClearRecent}
                      onUseGps={handleUseGps}
                      onStartPinDrop={handleStartPinDrop}
                      closeSignal={searchCloseSignal}
                      useServerSearch={backendStatus === 'connected'}
                      onServerUnreachable={handleServerUnreachable}
                      onFindRoutes={() => {
                        setSearchCloseSignal((n) => n + 1);
                        if (origin && destination && !sameEndpoint) setDetailRouteId(null);
                      }}
                    />

                    <div className="dip-map-chrome-enter flex flex-wrap items-center gap-1.5">
                      <DipmlTimePicker
                        dayOfWeek={selectedDayOfWeek}
                        hour={selectedHour}
                        serverTimeIso={liveContext?.fetchedAt ?? null}
                        onChange={handleChangeDepartureSlot}
                      />
                      {!detailRoute && (
                        <LiveContextPill
                          context={liveContext}
                          loading={liveContextLoading}
                          autoLiveRain={autoLiveRain}
                          onToggleAutoLiveRain={handleToggleAutoLiveRain}
                          onRefresh={handleRefreshLiveContext}
                          origin={origin}
                          destination={destination}
                          origPreferredKota={origPreferredKota}
                          destPreferredKota={destPreferredKota}
                          departureHour={selectedHour}
                        />
                      )}
                    </div>

                    <div className="dip-map-chrome-enter">
                      <ConditionChips
                        active={conditions}
                        onToggle={handleToggleCondition}
                        onClear={handleClearConditions}
                        layout="wrap"
                        showHeader
                      />
                    </div>

                    {plannerResultsNode && (
                      <div className="dip-map-chrome-enter border-t border-line pt-3">
                        {plannerResultsNode}
                      </div>
                    )}

                    <div className="dip-map-chrome-enter">
                      {renderPanelFooter()}
                    </div>
                  </div>
                </div>
              </motion.aside>
            ) : (
              <motion.div
                key="desktop-panel-collapsed"
                id="planner-main"
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -10 }}
                transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
                className="fixed left-4 top-4 z-20 flex items-center gap-2 rounded-[14px] border border-line bg-card/95 p-1.5 backdrop-blur-md"
                style={{ boxShadow: 'var(--shadow-float)' }}
              >
                <button
                  type="button"
                  onClick={handleGoHome}
                  aria-label={t('nav.backToHome')}
                  title={t('nav.backToHome')}
                  className="flex items-center gap-2 rounded-[10px] pl-1.5 pr-1 transition-opacity hover:opacity-80"
                >
                  <DipBrandMark size={26} />
                  <h1 className="m-0 text-[15px] font-bold tracking-[-0.02em] text-ink">
                    {t('brand.name')}
                  </h1>
                </button>
                <button
                  type="button"
                  onClick={() => setPanelOpen(true)}
                  aria-label={t('nav.expandPanel')}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-accent px-3 text-[12.5px] font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
                >
                  <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
                  <span>{t('nav.expandPanel')}</span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </>
      )}

      {/* ==================== MOBILE (<1024px) ==================== */}
      {!isHome && !isDesktop && (
        <>
          {/* Unified 2-row single-pill top header: Row 1 logo/options, Row 2 LEFT Current | RIGHT Target */}
          <header
            className="pointer-events-none fixed left-0 right-0 top-0 z-[15] px-3"
            style={{ paddingTop: 'max(10px, var(--safe-top))' }}
          >
            {(() => {
              const auroraState: 'none' | 'origin' | 'target' | 'both' =
                origin && destination
                  ? 'both'
                  : origin
                    ? 'origin'
                    : destination
                      ? 'target'
                      : 'none';

              const bothSet = Boolean(origin && destination);

              return (
                <div className="pointer-events-auto flex flex-col gap-1.5">
                  <div
                    className="rounded-[20px] border border-line bg-card/96 backdrop-blur-md"
                    style={{ boxShadow: 'var(--shadow-float)' }}
                  >
                    {/* Row 1: Brand left (tap to go Home) | EN | Prefs | Tutorial right */}
                    <div className="flex min-h-[46px] items-center justify-between gap-2 rounded-t-[19px] py-0.5 pl-3 pr-1">
                      <button
                        type="button"
                        onClick={handleGoHome}
                        aria-label={t('nav.backToHome')}
                        title={t('nav.backToHome')}
                        className="flex min-h-[44px] shrink-0 items-center gap-2 rounded-[10px] pr-1.5 transition-opacity hover:opacity-80"
                      >
                        <div ref={logoRef} className="inline-flex shrink-0">
                          <DipBrandMark size={24} />
                        </div>
                        <h1
                          ref={titleRef}
                          className="w-fit text-[15px] font-bold tracking-[-0.02em] text-ink"
                        >
                          {t('brand.name')}
                        </h1>
                      </button>

                      <div className="dip-map-chrome-enter">
                        <TopControls
                          lang={lang}
                          onChangeLang={handleChangeLang}
                          onOpenPreferences={handleOpenPreferences}
                          onOpenTutorial={handleOpenTutorial}
                          onOpenReport={() => handleOpenReport(activeRoute)}
                          hasCustomPreferences={customPrefs}
                          variant="mobile"
                        />
                      </div>
                    </div>

                    {/* Row 2: Continuous glass aurora pane — NO vertical lines around arrow, full black text */}
                    <div
                      ref={capsuleRef}
                      data-aurora-state={auroraState}
                      className="dip-aurora-host grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch rounded-b-[19px] border-t border-line bg-card/92"
                    >
                      <div className="dip-aurora-field" aria-hidden="true">
                        <span className="dip-aurora-orb dip-aurora-sky" />
                        <span className="dip-aurora-orb dip-aurora-warm" />
                        <span className="dip-aurora-orb dip-aurora-iris" />
                      </div>
                      <div className="dip-aurora-fog-left" aria-hidden="true" />
                      <div className="dip-aurora-fog-right" aria-hidden="true" />
                      <div className="dip-aurora-spec" aria-hidden="true" />

                      {/* LEFT: Current location */}
                      <div
                        className={`relative z-10 flex min-h-[58px] min-w-0 items-center rounded-bl-[19px] transition-colors duration-150 ${
                          pinDropTarget === 'origin'
                            ? 'bg-accent/10 ring-2 ring-inset ring-accent'
                            : ''
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setMobileSearchFocus('origin');
                            setMobileSearchOpen(true);
                          }}
                          aria-label={
                            origin
                              ? `${t('search.originLabel')}: ${origin.label}`
                              : t('search.originPlaceholder')
                          }
                          className="flex min-h-[58px] min-w-0 flex-1 flex-col justify-center rounded-bl-[19px] pl-3 pr-0.5 text-left transition-colors hover:bg-black/[0.03] active:bg-black/[0.06]"
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            <span
                              className="h-2 w-2 shrink-0 rounded-full bg-black"
                              aria-hidden="true"
                            />
                            <span className="truncate text-[10px] font-bold uppercase leading-none tracking-[0.04em] text-black">
                              {t('search.originShort')}
                            </span>
                          </span>
                          <span
                            className={`mt-1 truncate text-[13px] leading-tight text-black ${
                              origin ? 'font-bold' : 'font-semibold'
                            }`}
                          >
                            {origin ? origin.label : t('search.originShort')}
                          </span>
                        </button>

                        <button
                          type="button"
                          aria-pressed={pinDropTarget === 'origin'}
                          aria-label={
                            pinDropTarget === 'origin'
                              ? t('search.cancelPin')
                              : t('search.dropPinOrigin')
                          }
                          onClick={() =>
                            handleStartPinDrop(pinDropTarget === 'origin' ? null : 'origin')
                          }
                          className={`mr-0.5 inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[12px] transition-colors ${
                            pinDropTarget === 'origin'
                              ? 'bg-accent text-accent-ink'
                              : 'text-black/80 hover:bg-black/[0.05] hover:text-black'
                          }`}
                        >
                          <MapPinned className="h-4 w-4 shrink-0" aria-hidden="true" />
                        </button>
                      </div>

                      {/* CENTER: Clean open arrow or Swap — ZERO vertical border lines */}
                      {bothSet ? (
                        <button
                          type="button"
                          onClick={handleSwapEndpoints}
                          aria-label={t('search.swapStops')}
                          className="relative z-10 flex w-[44px] shrink-0 items-center justify-center text-black/80 transition-colors hover:bg-black/[0.04] hover:text-black active:scale-[0.96]"
                        >
                          <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      ) : (
                        <div
                          className="relative z-10 flex w-[22px] shrink-0 items-center justify-center text-black/80"
                          aria-hidden="true"
                        >
                          <ArrowRight className="h-3.5 w-3.5" />
                        </div>
                      )}

                      {/* RIGHT: Target location */}
                      <div
                        className={`relative z-10 flex min-h-[58px] min-w-0 items-center rounded-br-[19px] transition-colors duration-150 ${
                          pinDropTarget === 'destination'
                            ? 'bg-accent/10 ring-2 ring-inset ring-accent'
                            : ''
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setMobileSearchFocus('destination');
                            setMobileSearchOpen(true);
                          }}
                          aria-label={
                            destination
                              ? `${t('search.destinationLabel')}: ${destination.label}`
                              : t('search.destinationPlaceholder')
                          }
                          className="flex min-h-[58px] min-w-0 flex-1 flex-col justify-center pl-2 pr-0.5 text-left transition-colors hover:bg-black/[0.03] active:bg-black/[0.06]"
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            <span
                              className="h-2 w-2 shrink-0 rounded-[2px] bg-black"
                              aria-hidden="true"
                            />
                            <span className="truncate text-[10px] font-bold uppercase leading-none tracking-[0.04em] text-black">
                              {t('search.destinationShort')}
                            </span>
                          </span>
                          <span
                            className={`mt-1 truncate text-[13px] leading-tight text-black ${
                              destination ? 'font-bold' : 'font-semibold'
                            }`}
                          >
                            {destination ? destination.label : t('search.destinationShort')}
                          </span>
                        </button>

                        <button
                          type="button"
                          aria-pressed={pinDropTarget === 'destination'}
                          aria-label={
                            pinDropTarget === 'destination'
                              ? t('search.cancelPin')
                              : t('search.dropPinDestination')
                          }
                          onClick={() =>
                            handleStartPinDrop(
                              pinDropTarget === 'destination' ? null : 'destination',
                            )
                          }
                          className={`mr-0.5 inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[12px] transition-colors ${
                            pinDropTarget === 'destination'
                              ? 'bg-accent text-accent-ink'
                              : 'text-black/80 hover:bg-black/[0.05] hover:text-black'
                          }`}
                        >
                          <MapPinned className="h-4 w-4 shrink-0" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Compact live context & departure time strip while idle on mobile */}
                  {!hasBothEndpoints && (
                    <div className="dip-map-chrome-enter flex w-full min-w-0 items-center gap-1.5">
                      <DipmlTimePicker
                        dayOfWeek={selectedDayOfWeek}
                        hour={selectedHour}
                        serverTimeIso={liveContext?.fetchedAt ?? null}
                        onChange={handleChangeDepartureSlot}
                        compact
                      />
                      <div className="min-w-0 flex-1 flex justify-end">
                        <LiveContextPill
                          context={liveContext}
                          loading={liveContextLoading}
                          autoLiveRain={autoLiveRain}
                          onToggleAutoLiveRain={handleToggleAutoLiveRain}
                          onRefresh={handleRefreshLiveContext}
                          origin={origin}
                          destination={destination}
                          origPreferredKota={origPreferredKota}
                          destPreferredKota={destPreferredKota}
                          departureHour={selectedHour}
                          compact
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}
          </header>

          {/* Full mobile search overlay */}
          <AnimatePresence>
            {mobileSearchOpen && (
              <div
                className="fixed inset-0 z-40 flex flex-col"
                role="dialog"
                aria-modal="true"
                aria-label={t('search.sectionTitle')}
              >
                <motion.button
                  type="button"
                  aria-label={t('nav.close')}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.14 }}
                  onClick={() => setMobileSearchOpen(false)}
                  className="absolute inset-0 bg-ink/35 backdrop-blur-[2px]"
                />
                <motion.div
                  initial={{ y: -16, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={{ y: -12, opacity: 0 }}
                  transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                  className="scroll-subtle relative max-h-[88dvh] overflow-y-auto rounded-b-[20px] border-b border-line bg-card px-3.5 pb-4"
                  style={{
                    paddingTop: 'max(12px, var(--safe-top))',
                    boxShadow: 'var(--shadow-panel)',
                  }}
                >
                  <div className="mb-2.5 flex items-center justify-between">
                    <h2 className="m-0 text-[15px] font-bold tracking-[-0.015em] text-ink">
                      {t('search.sectionTitle')}
                    </h2>
                    <button
                      type="button"
                      onClick={() => setMobileSearchOpen(false)}
                      aria-label={t('nav.close')}
                      className="inline-flex h-11 w-11 items-center justify-center rounded-[10px] border border-line bg-paper text-ink"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>

                  <SearchBar
                    origin={origin}
                    destination={destination}
                    recentTrips={recentTrips}
                    pinDropTarget={pinDropTarget}
                    gpsStatus={gpsStatus}
                    gpsError={gpsError}
                    onSelectOrigin={(ep) => {
                      setOrigin(ep);
                      setDetailRouteId(null);
                    }}
                    onSelectDestination={(ep) => {
                      setDestination(ep);
                      setDetailRouteId(null);
                    }}
                    onSwap={handleSwapEndpoints}
                    onSelectRecentTrip={(trip) => applyTrip(trip.origin, trip.destination)}
                    onClearRecentTrips={handleClearRecent}
                    onUseGps={handleUseGps}
                    onStartPinDrop={handleStartPinDrop}
                    autoFocusTarget={mobileSearchFocus}
                    closeSignal={searchCloseSignal}
                    useServerSearch={backendStatus === 'connected'}
                    onServerUnreachable={handleServerUnreachable}
                    onFindRoutes={() => {
                      setSearchCloseSignal((n) => n + 1);
                      setMobileSearchOpen(false);
                      if (origin && destination && !sameEndpoint) {
                        setDetailRouteId(null);
                        setSheetSnap('half');
                      }
                    }}
                  />
                </motion.div>
              </div>
            )}
          </AnimatePresence>

          {/* Blurred focus scrim behind expanded mobile sheet (GPU opacity-only animation) */}
          <AnimatePresence>
            {hasBothEndpoints && sheetSnap !== 'collapsed' && (
              <motion.button
                key="mobile-sheet-backdrop"
                type="button"
                aria-label={t('common.sheetCollapse')}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                onClick={() => setSheetSnap('collapsed')}
                className="fixed inset-0 z-[18] cursor-pointer border-0 bg-paper/45 p-0 backdrop-blur-[6px]"
              />
            )}
          </AnimatePresence>

          {/* Mobile Framer Motion bottom sheet — fixed height + GPU-only translateY (zero layout thrash!) */}
          <AnimatePresence>
            {hasBothEndpoints && (
              <motion.section
                key="mobile-route-sheet"
                id="planner-main"
                aria-label={t('search.sectionTitle')}
                initial={{ y: sheetHeights.expanded, opacity: 0.96 }}
                animate={{
                  y: Math.max(0, sheetHeights.expanded - currentSheetHeight),
                  opacity: 1,
                }}
                exit={{ y: sheetHeights.expanded, opacity: 0 }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                className="fixed bottom-0 left-0 right-0 z-20 flex flex-col overflow-hidden rounded-t-[20px] border-t border-line bg-card"
                style={{
                  height: `${sheetHeights.expanded}px`,
                  willChange: 'transform',
                  boxShadow: '0 -4px 20px rgba(29,37,48,0.10)',
                  paddingBottom: 'var(--safe-bottom)',
                }}
              >
                {/* Drag handle / snap header */}
                <div
                  onPointerDown={handleSheetPointerDown}
                  onPointerUp={handleSheetPointerUp}
                  className="flex shrink-0 cursor-grab touch-none select-none flex-col items-center px-3 pt-2 pb-1.5 active:cursor-grabbing"
                >
                  <span className="h-1 w-10 rounded-full bg-ink/20" aria-hidden="true" />
                  <div className="mt-1.5 flex w-full items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-[12.5px] font-bold text-ink">
                      {detailRoute
                        ? t('routeDetail.title')
                        : routeResponse
                          ? t('tiers.routesFound', { count: routeResponse.routes.length })
                          : t('search.sectionTitle')}
                    </span>

                    <button
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onPointerUp={(e) => e.stopPropagation()}
                      onClick={() =>
                        setSheetSnap((prev) =>
                          prev === 'collapsed' ? 'half' : prev === 'half' ? 'expanded' : 'half',
                        )
                      }
                      aria-label={
                        sheetSnap === 'expanded'
                          ? t('common.sheetHalf')
                          : t('common.sheetExpand')
                      }
                      className="inline-flex h-11 min-w-[44px] items-center justify-center rounded-[10px] px-2 text-muted hover:bg-surface hover:text-ink"
                    >
                      {sheetSnap === 'expanded' ? (
                        <ChevronDown className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <ChevronUp className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Departure time, live weather/floods & condition chips always reachable at top of sheet */}
                <div className="flex shrink-0 flex-col gap-2 border-b border-line px-3 pb-2.5">
                  <div className="no-scrollbar -mx-1.5 -my-1.5 flex items-center gap-1.5 overflow-x-auto px-1.5 py-1.5">
                    <DipmlTimePicker
                      dayOfWeek={selectedDayOfWeek}
                      hour={selectedHour}
                      serverTimeIso={liveContext?.fetchedAt ?? null}
                      onChange={handleChangeDepartureSlot}
                      compact
                    />
                    {!detailRoute && (
                      <LiveContextPill
                        context={liveContext}
                        loading={liveContextLoading}
                        autoLiveRain={autoLiveRain}
                        onToggleAutoLiveRain={handleToggleAutoLiveRain}
                        onRefresh={handleRefreshLiveContext}
                        origin={origin}
                        destination={destination}
                        origPreferredKota={origPreferredKota}
                        destPreferredKota={destPreferredKota}
                        departureHour={selectedHour}
                        compact
                      />
                    )}
                  </div>
                  <ConditionChips
                    active={conditions}
                    onToggle={handleToggleCondition}
                    layout="scroll"
                  />
                </div>

                {/* Scrollable sheet body — hidden cleanly while collapsed so nothing slices */}
                <div
                  className={`scroll-subtle flex-1 overflow-y-auto px-3 py-3 transition-opacity duration-150 ${
                    sheetSnap === 'collapsed' ? 'pointer-events-none opacity-0' : 'opacity-100'
                  }`}
                  style={{
                    paddingBottom:
                      sheetSnap === 'half'
                        ? `${Math.max(24, sheetHeights.expanded - sheetHeights.half + 24)}px`
                        : '24px',
                  }}
                  aria-hidden={sheetSnap === 'collapsed'}
                >
                  {plannerResultsNode}
                  {renderPanelFooter()}
                </div>
              </motion.section>
            )}
          </AnimatePresence>
        </>
      )}

      {/* Drawers & Modals */}
      <PreferencesDrawer
        open={prefsOpen}
        preferences={preferences}
        onChange={handleUpdatePreferences}
        onReset={handleResetPreferences}
        onClose={handleClosePreferences}
        onSaveAndClose={handleSaveAndClosePrefs}
      />

      <TutorialDrawer
        open={tutorialOpen}
        lang={lang}
        onClose={handleCloseTutorial}
      />

      <ReportModal
        open={reportOpen}
        route={reportRoute}
        routeSummary={reportSummary}
        backendStatus={backendStatus}
        onClose={handleCloseReport}
        onSubmitted={handleReportSubmitted}
        onBackendReachability={handleBackendReachability}
      />

      {/* Toast notification — sits cleanly clear of mode pills, header, and left panel */}
      <AnimatePresence>
        {toast && (
          <motion.div
            role="status"
            aria-live="polite"
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
            className="fixed left-1/2 top-[174px] z-[60] max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-[12.5px] font-semibold text-card lg:left-auto lg:right-3.5 lg:top-[76px] lg:translate-x-0"
            style={{ boxShadow: 'var(--shadow-panel)' }}
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
