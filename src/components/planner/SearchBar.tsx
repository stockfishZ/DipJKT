import { useEffect, useId, useMemo, useRef, useState } from 'react';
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
import { searchPlaces } from '../../data/places';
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
  const { t } = useTranslation();
  const originInputId = useId();
  const destInputId = useId();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const originInputRef = useRef<HTMLInputElement | null>(null);
  const destInputRef = useRef<HTMLInputElement | null>(null);

  const [activeField, setActiveField] = useState<'origin' | 'destination' | null>(null);
  const [originQuery, setOriginQuery] = useState(origin?.label ?? '');
  const [destQuery, setDestQuery] = useState(destination?.label ?? '');
  const [remoteResult, setRemoteResult] = useState<{ query: string; places: Place[] } | null>(null);
  const onServerUnreachableRef = useRef(onServerUnreachable);
  onServerUnreachableRef.current = onServerUnreachable;

  // Keep text inputs synced when endpoints update externally (quick trips, map pins, swap)
  useEffect(() => {
    setOriginQuery(origin?.label ?? '');
  }, [origin?.label, origin?.coord?.[0], origin?.coord?.[1]]);

  useEffect(() => {
    setDestQuery(destination?.label ?? '');
  }, [destination?.label, destination?.coord?.[0], destination?.coord?.[1]]);

  // Close dropdown immediately when parent triggers external navigation (quick trips, swap, route pick)
  useEffect(() => {
    if (closeSignal > 0) {
      setActiveField(null);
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
        // Restore committed label if user dismissed without choosing
        setOriginQuery(origin?.label ?? '');
        setDestQuery(destination?.label ?? '');
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActiveField(null);
        setOriginQuery(origin?.label ?? '');
        setDestQuery(destination?.label ?? '');
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [activeField, origin?.label, destination?.label]);

  const activeQuery = activeField === 'origin' ? originQuery : activeField === 'destination' ? destQuery : '';

  const effectiveQuery = useMemo(() => {
    if (!activeField) return '';
    const trimmed = activeQuery.trim();
    const committedLabel =
      activeField === 'origin' ? origin?.label ?? '' : destination?.label ?? '';
    return trimmed && trimmed !== committedLabel ? trimmed : '';
  }, [activeField, activeQuery, origin?.label, destination?.label]);

  // Debounced server search via `/api/places/search` when backend is connected and user typed
  useEffect(() => {
    if (compact || !activeField || !useServerSearch || !effectiveQuery) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const response = await searchPlacesApi(effectiveQuery, 8, controller.signal);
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
    return searchPlaces(effectiveQuery, 8);
  }, [activeField, effectiveQuery]);

  const matchingPlaces =
    useServerSearch && remoteResult && remoteResult.query === effectiveQuery
      ? remoteResult.places
      : localMatchingPlaces;

  const handlePickPlace = (place: Place) => {
    const endpoint: RouteEndpoint = {
      label: place.name,
      coord: place.coord,
      placeId: place.id,
    };
    if (activeField === 'origin') {
      onSelectOrigin(endpoint);
      setOriginQuery(place.name);
      if (!destination) {
        setActiveField('destination');
        destInputRef.current?.focus();
      } else {
        setActiveField(null);
      }
    } else if (activeField === 'destination') {
      onSelectDestination(endpoint);
      setDestQuery(place.name);
      if (!origin) {
        setActiveField('origin');
        originInputRef.current?.focus();
      } else {
        setActiveField(null);
      }
    }
  };

  if (compact) {
    const hasBoth = Boolean(origin && destination);
    return (
      <div className="flex w-full items-center">
        <button
          type="button"
          onClick={onExpandRequest}
          className="flex min-h-[46px] min-w-0 flex-1 items-center gap-2.5 px-3.5 text-left transition-colors duration-150 hover:bg-surface/40 active:bg-surface/60"
          aria-label={hasBoth ? `${origin?.label} → ${destination?.label}. ${t('search.editTrip')}` : t('search.sectionTitle')}
        >
          <Search className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <div className="min-w-0 flex-1 truncate text-[13.5px] font-medium">
            {hasBoth ? (
              <span className="text-ink">
                <span className="font-semibold">{origin?.label}</span>
                <span className="mx-1.5 text-muted">→</span>
                <span className="font-semibold">{destination?.label}</span>
              </span>
            ) : origin ? (
              <span className="text-ink">
                <span className="font-semibold">{origin.label}</span>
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
              value={originQuery}
              placeholder={t('search.originInputPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              onFocus={() => setActiveField('origin')}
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
              value={destQuery}
              placeholder={t('search.destinationInputPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              onFocus={() => setActiveField('destination')}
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
        {activeField && effectiveQuery.length > 0 && (
          <motion.div
            key="search-dropdown"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
            className={`overflow-hidden rounded-[14px] border border-line bg-card ${
              isHome ? 'absolute left-0 right-0 top-[calc(100%+8px)] z-40' : ''
            }`}
            style={{ boxShadow: 'var(--shadow-panel)' }}
          >
            {/* Active target context & pin actions */}
            <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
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
              <ul role="listbox" aria-label={t('search.resultsLabel')} className="scroll-subtle flex max-h-[240px] flex-col gap-0.5 overflow-y-auto p-1.5">
                {matchingPlaces.map((place) => (
                  <li key={place.id}>
                    <button
                      type="button"
                      onClick={() => handlePickPlace(place)}
                      className="flex min-h-[44px] w-full flex-col justify-center rounded-[10px] px-3 py-1.5 text-left transition-colors duration-150 hover:bg-surface/65"
                    >
                      <div className="w-full truncate text-[13.5px] font-semibold text-ink">
                        {place.name}
                      </div>
                      <div className="w-full truncate text-[11.5px] text-muted">
                        {place.district}
                        {place.aliases.length > 0 ? ` · ${place.aliases[0].toUpperCase()}` : ''}
                      </div>
                    </button>
                  </li>
                ))}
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
