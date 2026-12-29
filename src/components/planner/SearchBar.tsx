import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeftRight,
  Building2,
  Clock,
  GraduationCap,
  Landmark,
  Loader2,
  LocateFixed,
  MapPin,
  MapPinned,
  Search,
  ShoppingBag,
  TrainFront,
  X,
} from 'lucide-react';
import { searchPlaces } from '../../data/places';
import { ApiClientError, searchPlacesApi } from '../../lib/api';
import type { RecentTrip } from '../../lib/storage';
import type { Place, PlaceCategory, RouteEndpoint } from '../../types';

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
}

function CategoryIcon({ category }: { category: PlaceCategory }) {
  switch (category) {
    case 'station':
      return <TrainFront className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />;
    case 'mall':
      return <ShoppingBag className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />;
    case 'campus':
      return <GraduationCap className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />;
    case 'office':
      return <Building2 className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />;
    case 'landmark':
      return <Landmark className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />;
    case 'neighborhood':
      return <MapPin className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />;
  }
}

export function SearchBar({
  origin,
  destination,
  recentTrips,
  pinDropTarget,
  gpsStatus,
  gpsError,
  onSelectOrigin,
  onSelectDestination,
  onSwap,
  onSelectRecentTrip,
  onClearRecentTrips,
  onUseGps,
  onStartPinDrop,
  onFindRoutes,
  compact = false,
  onExpandRequest,
  autoFocusTarget = null,
  closeSignal = 0,
  useServerSearch = false,
  onServerUnreachable,
}: SearchBarProps) {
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

  // Debounced server search via `/api/places/search` when backend is connected
  useEffect(() => {
    if (compact || !activeField || !useServerSearch) return;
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
    if (!activeField) return [];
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

  const shimmerTarget: 'origin' | 'destination' | null =
    pinDropTarget !== null
      ? null
      : origin && !destination
        ? 'destination'
        : !origin && destination
          ? 'origin'
          : null;

  return (
    <div ref={wrapperRef} className="relative flex flex-col gap-2">
      {/* Continuous 4-state frosted glass aurora spanning Current (LEFT) -> Target (RIGHT), no inner lines */}
      <div
        data-aurora-state={auroraState}
        className="dip-aurora-host grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch rounded-[14px] border border-line bg-card/95"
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
          className={`relative z-10 flex min-w-0 flex-col rounded-l-[13px] px-3 pb-1.5 pt-2 transition-colors duration-150 ${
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
              {t('search.originLabel')}
            </label>
          </div>
          <div className="flex min-h-[38px] items-center gap-0.5">
            <input
              ref={originInputRef}
              id={originInputId}
              type="text"
              value={originQuery}
              placeholder={t('search.originShort')}
              autoComplete="off"
              spellCheck={false}
              onFocus={() => setActiveField('origin')}
              onChange={(e) => {
                setOriginQuery(e.target.value);
                setActiveField('origin');
                if (!e.target.value.trim()) onSelectOrigin(null);
              }}
              className="min-h-[36px] min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-[7px] bg-transparent px-0.5 text-[13.5px] font-bold text-black placeholder:font-semibold placeholder:text-black/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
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

        {/* CENTER: Open Swap button — ZERO vertical divider lines */}
        <div className="relative z-10 flex shrink-0 items-center justify-center px-0.5">
          <button
            type="button"
            onClick={onSwap}
            aria-label={t('search.swapStops')}
            title={t('search.swapStops')}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-black/80 transition-colors duration-150 hover:bg-black/[0.05] hover:text-black active:scale-[0.95] lg:min-h-[34px] lg:min-w-[34px]"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* RIGHT: Target location */}
        <div
          className={`relative z-10 flex min-w-0 flex-col rounded-r-[13px] px-3 pb-1.5 pt-2 transition-colors duration-150 ${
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
              {t('search.destinationLabel')}
            </label>
          </div>
          <div className="flex min-h-[38px] items-center gap-0.5">
            <input
              ref={destInputRef}
              id={destInputId}
              type="text"
              value={destQuery}
              placeholder={t('search.destinationShort')}
              autoComplete="off"
              spellCheck={false}
              onFocus={() => setActiveField('destination')}
              onChange={(e) => {
                setDestQuery(e.target.value);
                setActiveField('destination');
                if (!e.target.value.trim()) onSelectDestination(null);
              }}
              className="min-h-[36px] min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-[7px] bg-transparent px-0.5 text-[13.5px] font-bold text-black placeholder:font-semibold placeholder:text-black/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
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

      {/* Calm guided next-step cue while one endpoint is set */}
      {shimmerTarget && !activeField && (
        <p role="status" className="px-1 text-[12px] font-semibold text-accent">
          {shimmerTarget === 'destination'
            ? t('search.nextStepTarget')
            : t('search.nextStepOrigin')}
        </p>
      )}

      {/* Inline quick utility actions: GPS + Drop pin */}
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

      {/* Graceful GPS error */}
      {gpsError && (
        <div
          role="alert"
          className="rounded-[10px] border border-danger/25 bg-danger-bg px-3 py-2 text-[12px] font-medium leading-snug text-danger"
        >
          {gpsError}
        </div>
      )}

      {/* Search dropdown */}
      <AnimatePresence>
        {activeField && (
          <motion.div
            key="search-dropdown"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
            className="overflow-hidden rounded-[14px] border border-line bg-card"
            style={{ boxShadow: 'var(--shadow-panel)' }}
          >
            {/* Active target context & pin actions */}
            <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
                {activeField === 'origin' ? t('search.originLabel') : t('search.destinationLabel')} ·{' '}
                {t('search.resultsLabel')}
              </span>
              <button
                type="button"
                onClick={() => {
                  onStartPinDrop(activeField);
                  setActiveField(null);
                }}
                className="text-[11.5px] font-semibold text-accent hover:underline"
              >
                {activeField === 'origin' ? t('search.dropPinOrigin') : t('search.dropPinDestination')}
              </button>
            </div>

            {matchingPlaces.length > 0 ? (
              <ul role="listbox" aria-label={t('search.resultsLabel')} className="scroll-subtle flex max-h-[220px] flex-col gap-0.5 overflow-y-auto p-1.5">
                {matchingPlaces.map((place) => (
                  <li key={place.id}>
                    <button
                      type="button"
                      onClick={() => handlePickPlace(place)}
                      className="flex min-h-[44px] w-full items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left transition-colors duration-150 hover:bg-surface/65"
                    >
                      <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] bg-paper">
                        <CategoryIcon category={place.category} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13.5px] font-semibold text-ink">
                          {place.name}
                        </div>
                        <div className="truncate text-[11.5px] text-muted">
                          {place.district}
                          {place.aliases.length > 0 ? ` · ${place.aliases[0].toUpperCase()}` : ''}
                        </div>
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

            {/* Recent trips when query is blank */}
            {!activeQuery.trim() && recentTrips.length > 0 && (
              <div className="border-t border-line px-1.5 py-2">
                <div className="mb-1 flex items-center justify-between px-1.5">
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    {t('search.recentTrips')}
                  </span>
                  <button
                    type="button"
                    onClick={onClearRecentTrips}
                    className="text-[11.5px] font-semibold text-muted hover:text-ink"
                  >
                    {t('search.clearRecent')}
                  </button>
                </div>
                <ul className="flex flex-col gap-0.5">
                  {recentTrips.slice(0, 3).map((trip) => (
                    <li key={trip.id}>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectRecentTrip(trip);
                          setActiveField(null);
                        }}
                        className="flex min-h-[44px] w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left text-[12.5px] font-medium text-ink transition-colors hover:bg-surface/65"
                      >
                        <Clock className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
                        <span className="truncate">
                          {trip.origin.label} → {trip.destination.label}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Honest [UNSOLVED] Jakarta place search note — cleanly separated below list */}
            <div className="border-t border-line bg-paper px-3 py-2 text-[11.5px] leading-snug text-muted">
              <span className="font-semibold text-ink">{t('search.landmarkNoteTitle')}. </span>
              <span>{t('search.landmarkNote')}</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
