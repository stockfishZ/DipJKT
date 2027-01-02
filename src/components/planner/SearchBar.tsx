import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeftRight,
  ArrowUpDown,
  Loader2,
  LocateFixed,
  MapPinned,
  Search,
  X,
} from 'lucide-react';
import {
  formatDistrictLabel,
  formatPlaceDisplayName,
  searchPlaces,
} from '../../data/places';
import { ApiClientError, searchPlacesApi } from '../../lib/api';
import type { RecentTrip } from '../../lib/storage';
import type { Place, RouteEndpoint } from '../../types';

export interface SearchBarProps {
  origin: RouteEndpoint | null;
  destination: RouteEndpoint | null;
  recentTrips: RecentTrip[];
  pinDropTarget: 'origin' | 'destination' | null;
  gpsStatus: 'idle' | 'loading' | 'error';
  gpsError: string | null;
  onSelectOrigin: (endpoint: RouteEndpoint | null) => void;
  onSelectDestination: (endpoint: RouteEndpoint | null) => void;
  onSwap: () => void;
  onSelectRecentTrip: (trip: RecentTrip) => void;
  onClearRecentTrips: () => void;
  onUseGps: (target: 'origin' | 'destination') => void;
  onStartPinDrop: (target: 'origin' | 'destination' | null) => void;
  onFindRoutes?: () => void;
  /** Render the compact 1-line summary bar for mobile header. */
  compact?: boolean;
  onExpandRequest?: () => void;
  /** Force focus into a field when opening search overlay on mobile. */
  autoFocusTarget?: 'origin' | 'destination' | null;
  /** Incremented by parent whenever dropdown must close (quick trip, route select, swap, pin drop). */
  closeSignal?: number;
  /** When true, queries the Rust backend `/api/places/search` (with automatic local fallback). */
  useServerSearch?: boolean;
  onServerUnreachable?: () => void;
  /** `home` hides utility buttons and floats dropdown cleanly over hero without layout shift. */
  variant?: 'default' | 'home';
  /** Optional ref attached to the aurora capsule for GPU FLIP morphing. */
  capsuleRef?: React.Ref<HTMLDivElement>;
}

const SEARCH_LIMIT = 10;

export function SearchBar({
  origin,
  destination,
  pinDropTarget,
  gpsStatus,
  gpsError,
  onSelectOrigin,
  onSelectDestination,
  onSwap,
  onUseGps,
  onStartPinDrop,
  onFindRoutes,
  compact = false,
  onExpandRequest,
  autoFocusTarget = null,
  closeSignal = 0,
  useServerSearch = false,
  onServerUnreachable,
  variant = 'default',
  capsuleRef,
}: SearchBarProps) {
  const isHome = variant === 'home';
  const { t, i18n } = useTranslation();
  const lang = i18n.language?.toLowerCase().startsWith('id') ? 'id' : 'en';
  const originInputId = useId();
  const destInputId = useId();
  const listboxId = useId();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const originInputRef = useRef<HTMLInputElement | null>(null);
  const destInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);
  const dropdownHeaderRef = useRef<HTMLDivElement | null>(null);

  const originDisplayLabel = origin ? formatPlaceDisplayName(origin.label, lang) : '';
  const destDisplayLabel = destination ? formatPlaceDisplayName(destination.label, lang) : '';

  const [activeField, setActiveField] = useState<'origin' | 'destination' | null>(null);
  const [originQuery, setOriginQuery] = useState(originDisplayLabel);
  const [destQuery, setDestQuery] = useState(destDisplayLabel);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [remoteResult, setRemoteResult] = useState<{ query: string; places: Place[] } | null>(null);
  const [homeDropdownLayout, setHomeDropdownLayout] = useState<{
    openUpward: boolean;
    maxListHeight: number;
  }>({ openUpward: false, maxListHeight: 210 });
  const onServerUnreachableRef = useRef(onServerUnreachable);
  onServerUnreachableRef.current = onServerUnreachable;

  // Keep text inputs synced when endpoints or UI language update externally
  useEffect(() => {
    setOriginQuery(originDisplayLabel);
  }, [originDisplayLabel, origin?.coord?.[0], origin?.coord?.[1]]);

  useEffect(() => {
    setDestQuery(destDisplayLabel);
  }, [destDisplayLabel, destination?.coord?.[0], destination?.coord?.[1]]);

  // Close dropdown immediately when parent triggers external navigation (quick trips, swap, route pick)
  useEffect(() => {
    if (closeSignal > 0) {
      setActiveField(null);
      setHighlightedIndex(-1);
    }
  }, [closeSignal]);

  useEffect(() => {
    if (compact || !autoFocusTarget) return;
    setActiveField(autoFocusTarget);
    const timer = window.setTimeout(() => {
      if (autoFocusTarget === 'origin') originInputRef.current?.focus();
      else destInputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [compact, autoFocusTarget]);

  // Close suggestions on outside click or Escape
  useEffect(() => {
    if (!activeField) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setActiveField(null);
        setHighlightedIndex(-1);
        // Restore committed display label if user dismissed without choosing
        setOriginQuery(originDisplayLabel);
        setDestQuery(destDisplayLabel);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActiveField(null);
        setHighlightedIndex(-1);
        setOriginQuery(originDisplayLabel);
        setDestQuery(destDisplayLabel);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [activeField, originDisplayLabel, destDisplayLabel]);

  const activeQuery = activeField === 'origin' ? originQuery : activeField === 'destination' ? destQuery : '';

  const effectiveQuery = useMemo(() => {
    if (!activeField) return '';
    const trimmed = activeQuery.trim();
    const committedLabel = activeField === 'origin' ? originDisplayLabel : destDisplayLabel;
    return trimmed && trimmed !== committedLabel ? trimmed : '';
  }, [activeField, activeQuery, originDisplayLabel, destDisplayLabel]);

  // Reset highlighted option whenever the active field or search text changes
  useEffect(() => {
    setHighlightedIndex(-1);
  }, [activeField, effectiveQuery]);

  // Debounced server search via `/api/places/search` when backend is connected and user typed
  useEffect(() => {
    if (compact || !activeField || !useServerSearch || !effectiveQuery) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const response = await searchPlacesApi(effectiveQuery, SEARCH_LIMIT, controller.signal);
          setRemoteResult({ query: effectiveQuery, places: response.results });
        } catch (err) {
          if (err instanceof ApiClientError && err.isAborted) return;
          if (err instanceof ApiClientError && err.isNetworkError) {
            onServerUnreachableRef.current?.();
          }
          setRemoteResult(null);
        }
      })();
    }, 150);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [compact, activeField, useServerSearch, effectiveQuery]);

  const localMatchingPlaces = useMemo(() => {
    if (!activeField || !effectiveQuery) return [];
    return searchPlaces(effectiveQuery, SEARCH_LIMIT);
  }, [activeField, effectiveQuery]);

  const matchingPlaces =
    useServerSearch && remoteResult && remoteResult.query === effectiveQuery
      ? remoteResult.places
      : localMatchingPlaces;

  const isDropdownOpen = Boolean(activeField && effectiveQuery.length > 0);
  const activeOptionIndex =
    isDropdownOpen && matchingPlaces.length > 0
      ? Math.min(highlightedIndex, matchingPlaces.length - 1)
      : -1;

  // Keep the floating Home dropdown clear of the actual rendered EN/Prefs/Flag dock (and soft keyboard)
  useLayoutEffect(() => {
    if (!isHome || !isDropdownOpen) return;
    let rafId = 0;
    let cancelled = false;

    const measure = () => {
      if (cancelled) return;
      const host = wrapperRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      const vv = window.visualViewport;
      const vh = vv ? vv.height : window.innerHeight;
      const vw = window.innerWidth;
      const isKeyboardOpen = Boolean(vv && vv.height < window.innerHeight - 80);

      let bottomLimit = vh - (isKeyboardOpen ? 16 : vw < 1024 ? 90 : 86);
      if (!isKeyboardOpen) {
        const dock = Array.from(document.querySelectorAll('nav')).find((el) => {
          const r = el.getBoundingClientRect();
          return r.height > 24 && r.bottom > vh - 120;
        });
        if (dock) {
          bottomLimit = Math.min(bottomLimit, dock.getBoundingClientRect().top - 24);
        }
      }

      const headerH = dropdownHeaderRef.current?.getBoundingClientRect().height ?? 36;
      // 8px offset gap + header + 2px outer border + 4px shadow/rounding safety
      const chromeHeight = 8 + Math.ceil(headerH) + 6;
      const spaceBelow = bottomLimit - rect.bottom - chromeHeight;
      const spaceAbove = rect.top - 16 - chromeHeight;
      const openUpward = spaceBelow < 132 && spaceAbove > spaceBelow;
      const available = openUpward ? spaceAbove : spaceBelow;
      const maxCap = vw >= 1024 && vh <= 820 ? 228 : 260;
      const nextMax = Math.min(maxCap, Math.max(88, Math.floor(available)));

      setHomeDropdownLayout((prev) =>
        prev.openUpward === openUpward && prev.maxListHeight === nextMax
          ? prev
          : { openUpward, maxListHeight: nextMax },
      );
    };

    measure();
    rafId = window.requestAnimationFrame(measure);
    void document.fonts?.ready.then(measure);

    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro) {
      if (wrapperRef.current) ro.observe(wrapperRef.current);
      const mainEl = wrapperRef.current?.closest('main');
      if (mainEl) ro.observe(mainEl);
    }

    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('scroll', measure);
    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('scroll', measure);
    };
  }, [isHome, isDropdownOpen]);

  useEffect(() => {
    if (activeOptionIndex >= 0) {
      optionRefs.current[activeOptionIndex]?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeOptionIndex]);

  const handlePickPlace = (place: Place) => {
    const endpoint: RouteEndpoint = {
      label: place.name,
      coord: place.coord,
      placeId: place.id,
    };
    const displayLabel = formatPlaceDisplayName(place.name, lang);
    setHighlightedIndex(-1);
    if (activeField === 'origin') {
      onSelectOrigin(endpoint);
      setOriginQuery(displayLabel);
      if (!destination) {
        setActiveField('destination');
        destInputRef.current?.focus();
      } else {
        setActiveField(null);
      }
    } else if (activeField === 'destination') {
      onSelectDestination(endpoint);
      setDestQuery(displayLabel);
      if (!origin) {
        setActiveField('origin');
        originInputRef.current?.focus();
      } else {
        setActiveField(null);
      }
    }
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (!activeField) return;
      event.preventDefault();
      setActiveField(null);
      setHighlightedIndex(-1);
      setOriginQuery(originDisplayLabel);
      setDestQuery(destDisplayLabel);
      return;
    }

    if (!isDropdownOpen || matchingPlaces.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedIndex((prev) =>
        prev < 0 || prev >= matchingPlaces.length - 1 ? 0 : prev + 1,
      );
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedIndex((prev) =>
        prev <= 0 ? matchingPlaces.length - 1 : prev - 1,
      );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const targetIndex = activeOptionIndex >= 0 ? activeOptionIndex : 0;
      const picked = matchingPlaces[targetIndex];
      if (picked) handlePickPlace(picked);
    }
  };

  const formatPlaceMeta = (place: Place): string => {
    const categoryLabel = t(`search.categories.${place.category}`);
    const districtLabel = formatDistrictLabel(place.district, lang);
    const subArea = place.subArea?.trim();
    const locationLabel = subArea ? `${subArea}, ${districtLabel}` : districtLabel;
    const parts = [categoryLabel, locationLabel].filter(Boolean);
    if (place.category === 'station' && place.aliases.length > 0) {
      parts.push(place.aliases[0].toUpperCase());
    }
    return parts.join(' · ');
  };

  if (compact) {
    const hasBoth = Boolean(origin && destination);
    return (
      <div className="flex w-full items-center">
        <button
          type="button"
          onClick={onExpandRequest}
          className="flex min-h-[46px] min-w-0 flex-1 items-center gap-2.5 px-3.5 text-left transition-colors duration-150 hover:bg-surface/40 active:bg-surface/60"
          aria-label={hasBoth ? `${originDisplayLabel} → ${destDisplayLabel}. ${t('search.editTrip')}` : t('search.sectionTitle')}
        >
          <Search className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <div className="min-w-0 flex-1 truncate text-[13.5px] font-medium">
            {hasBoth ? (
              <span className="text-ink">
                <span className="font-semibold">{originDisplayLabel}</span>
                <span className="mx-1.5 text-muted">→</span>
                <span className="font-semibold">{destDisplayLabel}</span>
              </span>
            ) : origin ? (
              <span className="text-ink">
                <span className="font-semibold">{originDisplayLabel}</span>
                <span className="mx-1.5 text-muted">→</span>
                <span className="text-muted">{t('search.destinationLabel')}</span>
              </span>
            ) : (
              <span className="text-muted">
                {t('search.originLabel')} → {t('search.destinationLabel')}
              </span>
            )}
          </div>
        </button>

        {hasBoth && (
          <button
            type="button"
            onClick={onSwap}
            aria-label={t('search.swapStops')}
            className="inline-flex h-[46px] w-[46px] shrink-0 items-center justify-center border-l border-line text-ink transition-colors duration-150 hover:bg-surface/60 active:scale-[0.96]"
          >
            <ArrowLeftRight className="h-4 w-4 text-muted" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  const auroraState: 'none' | 'origin' | 'target' | 'both' =
    origin && destination
      ? 'both'
      : origin
        ? 'origin'
        : destination
          ? 'target'
          : 'none';

  return (
    <div ref={wrapperRef} className="relative flex flex-col gap-2 overflow-visible">
      {/* Continuous 4-state frosted glass aurora: stacked top/bottom on phones (<640px), side-by-side on sm+ */}
      <div
        ref={capsuleRef}
        data-aurora-state={auroraState}
        className="dip-aurora-host grid grid-cols-[minmax(0,1fr)_auto] items-stretch rounded-[14px] border border-line bg-card/95 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
      >
        <div className="dip-aurora-field" aria-hidden="true">
          <span className="dip-aurora-orb dip-fog-a-1" />
          <span className="dip-aurora-orb dip-fog-a-2" />
          <span className="dip-aurora-orb dip-fog-b-1" />
          <span className="dip-aurora-orb dip-fog-b-2" />
        </div>
        <div className="dip-aurora-fog-left" aria-hidden="true" />
        <div className="dip-aurora-fog-right" aria-hidden="true" />
        <div className="dip-aurora-spec" aria-hidden="true" />

        {/* TOP (phone) / LEFT (sm+): Current location */}
        <div
          className={`relative z-10 col-start-1 row-start-1 flex min-w-0 flex-col rounded-tl-[13px] px-3 pb-1.5 pt-2 transition-colors duration-150 sm:rounded-l-[13px] ${
            pinDropTarget === 'origin'
              ? 'bg-accent/10 ring-2 ring-inset ring-accent'
              : ''
          }`}
        >
          <div className="flex items-center gap-1.5 px-0.5">
            <span
              className="h-2 w-2 shrink-0 rounded-full bg-black"
              aria-hidden="true"
            />
            <label
              htmlFor={originInputId}
              className="truncate text-[10px] font-bold uppercase tracking-[0.05em] text-black"
            >
              <span className="max-[360px]:hidden">{t('search.originLabel')}</span>
              <span className="min-[361px]:hidden">{t('search.originShort')}</span>
            </label>
          </div>
          <div className="flex min-h-[44px] items-center gap-0.5 lg:min-h-[38px]">
            <input
              ref={originInputRef}
              id={originInputId}
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={isDropdownOpen && activeField === 'origin'}
              aria-controls={isDropdownOpen && activeField === 'origin' ? listboxId : undefined}
              aria-activedescendant={
                isDropdownOpen && activeField === 'origin' && activeOptionIndex >= 0
                  ? `${listboxId}-opt-${activeOptionIndex}`
                  : undefined
              }
              value={originQuery}
              placeholder={t('search.originInputPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              onFocus={() => setActiveField('origin')}
              onKeyDown={handleInputKeyDown}
              onChange={(e) => {
                setOriginQuery(e.target.value);
                setActiveField('origin');
                if (!e.target.value.trim()) onSelectOrigin(null);
              }}
              className="dip-bare-input min-h-[36px] min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-[7px] bg-transparent px-0.5 text-[13px] min-[400px]:text-[13.5px] font-bold text-black placeholder:font-semibold placeholder:text-black/70 focus:outline-none focus-visible:outline-none focus:ring-0 focus-visible:ring-0"
            />
            {originQuery && (
              <button
                type="button"
                onClick={() => {
                  setOriginQuery('');
                  onSelectOrigin(null);
                  originInputRef.current?.focus();
                }}
                aria-label={t('search.clearStop')}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-black/70 transition-colors hover:bg-black/[0.06] hover:text-black lg:h-7 lg:w-7"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* Open Swap button — right column spanning both rows on phone, center on sm+ (ZERO divider lines) */}
        <div className="relative z-10 col-start-2 row-span-2 row-start-1 flex shrink-0 items-center justify-center px-1 sm:row-span-1 sm:px-0.5">
          <button
            type="button"
            onClick={onSwap}
            aria-label={t('search.swapStops')}
            title={t('search.swapStops')}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-black/80 transition-colors duration-150 hover:bg-black/[0.05] hover:text-black active:scale-[0.95] lg:min-h-[34px] lg:min-w-[34px]"
          >
            <ArrowUpDown className="h-4 w-4 sm:hidden" aria-hidden="true" />
            <ArrowLeftRight className="hidden h-3.5 w-3.5 sm:block" aria-hidden="true" />
          </button>
        </div>

        {/* BOTTOM (phone) / RIGHT (sm+): Target location */}
        <div
          className={`relative z-10 col-start-1 row-start-2 flex min-w-0 flex-col rounded-bl-[13px] px-3 pb-2 pt-1.5 transition-colors duration-150 sm:col-start-3 sm:row-start-1 sm:rounded-bl-none sm:rounded-r-[13px] sm:pb-1.5 sm:pt-2 ${
            pinDropTarget === 'destination'
              ? 'bg-accent/10 ring-2 ring-inset ring-accent'
              : ''
          }`}
        >
          <div className="flex items-center gap-1.5 px-0.5">
            <span
              className="h-2 w-2 shrink-0 rounded-[2px] bg-black"
              aria-hidden="true"
            />
            <label
              htmlFor={destInputId}
              className="truncate text-[10px] font-bold uppercase tracking-[0.05em] text-black"
            >
              <span className="max-[360px]:hidden">{t('search.destinationLabel')}</span>
              <span className="min-[361px]:hidden">{t('search.destinationShort')}</span>
            </label>
          </div>
          <div className="flex min-h-[44px] items-center gap-0.5 lg:min-h-[38px]">
            <input
              ref={destInputRef}
              id={destInputId}
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={isDropdownOpen && activeField === 'destination'}
              aria-controls={isDropdownOpen && activeField === 'destination' ? listboxId : undefined}
              aria-activedescendant={
                isDropdownOpen && activeField === 'destination' && activeOptionIndex >= 0
                  ? `${listboxId}-opt-${activeOptionIndex}`
                  : undefined
              }
              value={destQuery}
              placeholder={t('search.destinationInputPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              onFocus={() => setActiveField('destination')}
              onKeyDown={handleInputKeyDown}
              onChange={(e) => {
                setDestQuery(e.target.value);
                setActiveField('destination');
                if (!e.target.value.trim()) onSelectDestination(null);
              }}
              className="dip-bare-input min-h-[36px] min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-[7px] bg-transparent px-0.5 text-[13px] min-[400px]:text-[13.5px] font-bold text-black placeholder:font-semibold placeholder:text-black/70 focus:outline-none focus-visible:outline-none focus:ring-0 focus-visible:ring-0"
            />
            {destQuery && (
              <button
                type="button"
                onClick={() => {
                  setDestQuery('');
                  onSelectDestination(null);
                  destInputRef.current?.focus();
                }}
                aria-label={t('search.clearStop')}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-black/70 transition-colors hover:bg-black/[0.06] hover:text-black lg:h-7 lg:w-7"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Inline quick utility actions: GPS + Drop pin (hidden on calm Home screen) */}
      {!isHome && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={gpsStatus === 'loading'}
            onClick={() => onUseGps(activeField ?? (origin ? 'destination' : 'origin'))}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border border-line bg-card px-2.5 text-[12px] font-semibold text-ink transition-colors duration-150 hover:bg-surface/70 disabled:opacity-70 lg:min-h-[32px]"
          >
            {gpsStatus === 'loading' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
            ) : (
              <LocateFixed className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            )}
            <span>{gpsStatus === 'loading' ? t('search.locating') : t('search.useMyLocation')}</span>
          </button>

          <button
            type="button"
            aria-pressed={pinDropTarget !== null}
            onClick={() => {
              if (pinDropTarget) {
                onStartPinDrop(null);
              } else {
                onStartPinDrop(activeField ?? (!origin ? 'origin' : 'destination'));
                setActiveField(null);
              }
            }}
            className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border px-2.5 text-[12px] font-semibold transition-colors duration-150 lg:min-h-[32px] ${
              pinDropTarget
                ? 'border-accent bg-accent text-accent-ink'
                : 'border-line bg-card text-ink hover:bg-surface/70'
            }`}
          >
            <MapPinned className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {pinDropTarget
                ? t('search.cancelPin')
                : activeField === 'destination' || (origin && !destination)
                  ? t('search.dropPinDestination')
                  : t('search.dropPin')}
            </span>
          </button>

          {origin && destination && onFindRoutes && (
            <button
              type="button"
              onClick={() => {
                setActiveField(null);
                onFindRoutes();
              }}
              className="ml-auto inline-flex min-h-[44px] items-center rounded-[10px] bg-accent px-3 text-[12px] font-semibold text-accent-ink transition-colors duration-150 hover:bg-accent-hover active:scale-[0.98] lg:min-h-[32px]"
            >
              {t('search.findRoutes')}
            </button>
          )}
        </div>
      )}

      {/* Graceful GPS error */}
      {!isHome && gpsError && (
        <div
          role="alert"
          className="rounded-[10px] border border-danger/25 bg-danger-bg px-3 py-2 text-[12px] font-medium leading-snug text-danger"
        >
          {gpsError}
        </div>
      )}

      {/* Search dropdown — only shown after the user types a query */}
      <AnimatePresence>
        {isDropdownOpen && (
          <motion.div
            key="search-dropdown"
            initial={{ opacity: 0, y: isHome && homeDropdownLayout.openUpward ? 4 : -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: isHome && homeDropdownLayout.openUpward ? 4 : -4 }}
            transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
            className={`overflow-hidden rounded-[14px] border border-line bg-card ${
              isHome
                ? homeDropdownLayout.openUpward
                  ? 'absolute bottom-[calc(100%+8px)] left-0 right-0 z-40'
                  : 'absolute left-0 right-0 top-[calc(100%+8px)] z-40'
                : ''
            }`}
            style={{ boxShadow: 'var(--shadow-panel)' }}
          >
            {/* Active target context & pin actions */}
            <div
              ref={dropdownHeaderRef}
              className="flex items-center justify-between gap-2 border-b border-line px-3 py-2"
            >
              <span className="min-w-0 truncate text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
                {isHome
                  ? t('search.resultsLabel')
                  : `${activeField === 'origin' ? t('search.originLabel') : t('search.destinationLabel')} · ${t('search.resultsLabel')}`}
              </span>
              <button
                type="button"
                onClick={() => {
                  onStartPinDrop(activeField);
                  setActiveField(null);
                }}
                className="shrink-0 whitespace-nowrap text-[11.5px] font-semibold text-accent hover:underline"
              >
                {isHome
                  ? t('search.dropPin')
                  : activeField === 'origin'
                    ? t('search.dropPinOrigin')
                    : t('search.dropPinDestination')}
              </button>
            </div>

            {matchingPlaces.length > 0 ? (
              <ul
                id={listboxId}
                role="listbox"
                aria-label={t('search.resultsLabel')}
                style={
                  isHome ? { maxHeight: `${homeDropdownLayout.maxListHeight}px` } : undefined
                }
                className={`scroll-subtle flex flex-col gap-0.5 overflow-y-auto p-1.5 ${
                  isHome ? '' : 'max-h-[260px]'
                }`}
              >
                {matchingPlaces.map((place, index) => {
                  const isHighlighted = index === activeOptionIndex;
                  return (
                    <li
                      key={place.id}
                      id={`${listboxId}-opt-${index}`}
                      ref={(el) => {
                        optionRefs.current[index] = el;
                      }}
                      role="option"
                      aria-selected={isHighlighted}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setHighlightedIndex(index)}
                      onClick={() => handlePickPlace(place)}
                      className={`flex min-h-[44px] w-full cursor-pointer flex-col justify-center rounded-[10px] px-3 py-1.5 text-left transition-colors duration-150 ${
                        isHighlighted ? 'bg-surface/85' : 'hover:bg-surface/65'
                      }`}
                    >
                      <div className="w-full truncate text-[13.5px] font-semibold text-ink">
                        {formatPlaceDisplayName(place.name, lang)}
                      </div>
                      <div className="w-full truncate text-[11.5px] text-muted">
                        {formatPlaceMeta(place)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="px-3 py-4 text-center">
                <p className="text-[13px] font-semibold text-ink">{t('search.noMatches')}</p>
                <p className="mt-1 text-[12px] leading-snug text-muted">{t('search.noMatchesHint')}</p>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
