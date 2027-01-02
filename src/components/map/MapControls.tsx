import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Compass,
  Info,
  Layers,
  Loader2,
  LocateFixed,
  Minus,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  MODE_COLORS,
  MODE_SHORT_LABELS,
  PIN_COLORS,
  TRANSIT_FILTER_MODES,
  type FilterableTransitMode,
} from './mapStyles';

export interface MapControlsProps {
  enabledModes: Set<FilterableTransitMode>;
  onToggleMode: (mode: FilterableTransitMode) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetView: () => void;
  onGpsLocate?: () => void;
  gpsStatus?: 'idle' | 'loading' | 'error';
  leftInsetPx?: number;
  bottomInsetPx?: number;
  isSchematicMode?: boolean;
  onRetryTiles?: () => void;
  lineCount?: number;
  stopCount?: number;
  /** Calm arrival Home mode: fades out and disables all map controls/legends/info. */
  homeMode?: boolean;
  /** True when the mobile route sheet is expanded above its collapsed bar. */
  mobileSheetOpen?: boolean;
}

function MapControlsComponent({
  enabledModes,
  onToggleMode,
  onZoomIn,
  onZoomOut,
  onResetView,
  onGpsLocate,
  gpsStatus = 'idle',
  leftInsetPx = 0,
  bottomInsetPx = 0,
  isSchematicMode = false,
  onRetryTiles,
  lineCount,
  stopCount,
  homeMode = false,
  mobileSheetOpen = false,
}: MapControlsProps) {
  const { t, i18n } = useTranslation();
  const localeTag = i18n.language === 'id' ? 'id-ID' : 'en-US';
  const [legendOpen, setLegendOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [mobileLegendBounds, setMobileLegendBounds] = useState<{
    top: number;
    maxHeight: number;
  }>({ top: 232, maxHeight: 320 });
  const legendRef = useRef<HTMLDivElement | null>(null);
  const legendButtonRef = useRef<HTMLButtonElement | null>(null);
  const infoRef = useRef<HTMLDivElement | null>(null);
  const infoButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!legendOpen && !infoOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (legendOpen) {
          setLegendOpen(false);
          legendButtonRef.current?.focus();
        }
        if (infoOpen) {
          setInfoOpen(false);
          infoButtonRef.current?.focus();
        }
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        legendOpen &&
        legendRef.current &&
        !legendRef.current.contains(target) &&
        legendButtonRef.current &&
        !legendButtonRef.current.contains(target)
      ) {
        setLegendOpen(false);
      }
      if (
        infoOpen &&
        infoRef.current &&
        !infoRef.current.contains(target) &&
        infoButtonRef.current &&
        !infoButtonRef.current.contains(target)
      ) {
        setInfoOpen(false);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [legendOpen, infoOpen]);

  useEffect(() => {
    if (homeMode || mobileSheetOpen) {
      setLegendOpen(false);
      setInfoOpen(false);
    }
  }, [homeMode, mobileSheetOpen]);

  useLayoutEffect(() => {
    if (!legendOpen || typeof window === 'undefined') return;

    const updateBounds = () => {
      const vh = window.innerHeight;
      const headerRect = document.querySelector('header')?.getBoundingClientRect();
      const headerBottom =
        headerRect && headerRect.bottom > 0 ? headerRect.bottom : 224;
      const safeBottomInset = Math.max(0, bottomInsetPx);
      const rawTop = Math.round(headerBottom + 8);
      const maxTop = Math.max(88, vh - safeBottomInset - 180);
      const top = Math.min(Math.max(88, rawTop), maxTop);
      const maxHeight = Math.max(160, Math.round(vh - top - safeBottomInset - 68));
      setMobileLegendBounds((prev) =>
        prev.top === top && prev.maxHeight === maxHeight ? prev : { top, maxHeight },
      );
    };

    updateBounds();
    window.addEventListener('resize', updateBounds);
    window.addEventListener('orientationchange', updateBounds);
    return () => {
      window.removeEventListener('resize', updateBounds);
      window.removeEventListener('orientationchange', updateBounds);
    };
  }, [legendOpen, bottomInsetPx]);

  const cssVars = {
    '--dip-map-left': `${Math.max(0, leftInsetPx)}px`,
    '--dip-map-bottom': `${Math.max(0, bottomInsetPx)}px`,
  } as React.CSSProperties;

  const isSheetCoveringScreen = bottomInsetPx > 460;

  return (
    <div
      style={cssVars}
      aria-hidden={homeMode || undefined}
      inert={homeMode}
      className={`pointer-events-none absolute inset-0 z-10 transition-opacity duration-300 ${
        homeMode ? 'opacity-0' : 'opacity-100'
      }`}
    >
      {/* Mode filter pills — aligned cleanly along bottom without overlapping right button stack */}
      <div
        className={`absolute transition-opacity duration-200 max-lg:left-3 max-lg:right-[68px] max-lg:bottom-[calc(var(--dip-map-bottom)+12px)] lg:left-[calc(var(--dip-map-left)+16px)] lg:bottom-5 lg:right-16 ${
          homeMode || isSheetCoveringScreen
            ? 'pointer-events-none max-lg:opacity-0'
            : 'pointer-events-auto opacity-100'
        }`}
      >
        <div
          role="group"
          aria-label={t('map.modeFilters')}
          className="flex items-center gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] sm:gap-1.5 [&::-webkit-scrollbar]:hidden"
        >
          {TRANSIT_FILTER_MODES.map((mode) => {
            const active = enabledModes.has(mode);
            const color = MODE_COLORS[mode];
            const fullLabel =
              mode === 'tj'
                ? t('modes.tjShort', 'TJ')
                : mode === 'mikrotrans'
                  ? t('modes.mikrotrans', 'Mikrotrans')
                  : t(`modes.${mode}`, MODE_SHORT_LABELS[mode]);
            const compactLabel =
              mode === 'mikrotrans' ? t('modes.mikrotransShort', 'JAK') : fullLabel;

            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                aria-label={t(`modes.${mode}`, fullLabel)}
                onClick={() => onToggleMode(mode)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 text-[11px] font-semibold tracking-tight transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2c5877] min-h-[44px] sm:gap-1.5 sm:px-3 sm:text-xs lg:min-h-[34px] ${
                  active
                    ? 'border-[#1d2530]/15 bg-[#fcfbf9] text-[#1d2530] shadow-[0_1px_4px_rgba(29,37,48,0.10)] hover:bg-[#f3f1ec]'
                    : 'border-[#1d2530]/10 bg-[#fcfbf9]/90 text-[#5a6270] hover:bg-[#fcfbf9] hover:text-[#1d2530] lg:backdrop-blur-sm'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-2 w-2 shrink-0 rounded-full transition-opacity sm:h-2.5 sm:w-2.5"
                  style={{
                    backgroundColor: active ? color : '#B0B8C1',
                    boxShadow:
                      active && mode === 'mikrotrans'
                        ? `0 0 0 1.5px #FFFFFF, 0 0 0 2.5px ${color}`
                        : undefined,
                  }}
                />
                {mode === 'mikrotrans' ? (
                  <>
                    <span className="sm:hidden">{compactLabel}</span>
                    <span className="hidden sm:inline">{fullLabel}</span>
                  </>
                ) : (
                  <span>{fullLabel}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Legend popover — portaled to body at z-[25], dynamically measured below mobile header */}
      {!homeMode &&
        legendOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={legendRef}
            role="dialog"
            aria-label={t('map.legendTitle')}
            style={
              {
                '--dip-legend-top': `${mobileLegendBounds.top}px`,
                '--dip-legend-max-h': `${mobileLegendBounds.maxHeight}px`,
              } as React.CSSProperties
            }
            className="pointer-events-auto fixed z-[25] overflow-y-auto rounded-2xl border border-[#1d2530]/12 bg-[#fcfbf9] p-3.5 text-[#1d2530] shadow-[0_8px_24px_rgba(29,37,48,0.14)] max-lg:inset-x-3 max-lg:top-[var(--dip-legend-top)] max-lg:mx-auto max-lg:max-w-[340px] max-lg:max-h-[var(--dip-legend-max-h)] lg:inset-x-auto lg:left-auto lg:top-auto lg:right-[62px] lg:bottom-5 lg:w-[272px] lg:max-h-[calc(100dvh-88px)] lg:bg-[#fcfbf9]/98 lg:backdrop-blur-sm"
          >
          <div className="mb-2.5 flex items-center justify-between border-b border-[#1d2530]/10 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[#3F4752]">
              {t('map.legendTitle')}
            </h3>
            <button
              type="button"
              aria-label={t('map.legendClose')}
              onClick={() => setLegendOpen(false)}
              className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-[#5a6270] transition hover:bg-[#e6e2d9]/60 hover:text-[#1d2530] focus-visible:outline-2 focus-visible:outline-[#2c5877] lg:h-8 lg:w-8"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <ul className="flex flex-col gap-2 text-xs text-[#2B3139]">
            <li className="flex items-center gap-2.5">
              <svg width="28" height="10" aria-hidden="true" className="shrink-0">
                <line
                  x1="1"
                  y1="5"
                  x2="27"
                  y2="5"
                  stroke={MODE_COLORS.mrt}
                  strokeWidth="4"
                  strokeLinecap="round"
                />
              </svg>
              <span>{t('modes.mrt')}</span>
            </li>
            <li className="flex items-center gap-2.5">
              <svg width="28" height="10" aria-hidden="true" className="shrink-0">
                <line
                  x1="1"
                  y1="5"
                  x2="27"
                  y2="5"
                  stroke={MODE_COLORS.lrt}
                  strokeWidth="3.5"
                  strokeLinecap="round"
                />
              </svg>
              <span>{t('modes.lrt')}</span>
            </li>
            <li className="flex items-center gap-2.5">
              <svg width="28" height="10" aria-hidden="true" className="shrink-0">
                <line
                  x1="1"
                  y1="5"
                  x2="27"
                  y2="5"
                  stroke={MODE_COLORS.krl}
                  strokeWidth="3.5"
                  strokeLinecap="round"
                />
              </svg>
              <span>{t('modes.krl')}</span>
            </li>
            <li className="flex items-center gap-2.5">
              <svg width="28" height="10" aria-hidden="true" className="shrink-0">
                <line
                  x1="1"
                  y1="5"
                  x2="27"
                  y2="5"
                  stroke={MODE_COLORS.tj}
                  strokeWidth="3"
                  strokeLinecap="round"
                />
              </svg>
              <span>{t('modes.tj')}</span>
            </li>
            <li className="flex items-start gap-2.5">
              <svg width="28" height="12" aria-hidden="true" className="mt-0.5 shrink-0">
                <line
                  x1="1"
                  y1="6"
                  x2="20"
                  y2="6"
                  stroke={MODE_COLORS.mikrotrans}
                  strokeWidth="2.8"
                  strokeDasharray="4 3"
                />
                <path
                  d="M17 2.5 L23 6 L17 9.5"
                  fill="none"
                  stroke="#9A4D00"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <div>
                <div>{t('modes.mikrotrans')}</div>
                <div className="text-[11px] leading-snug text-[#64707D]">
                  {t('map.loopDirectionNote')}
                </div>
              </div>
            </li>

            <li className="my-0.5 flex items-center gap-2.5 border-t border-[#1d2530]/10 pt-2">
              <svg width="28" height="12" aria-hidden="true" className="shrink-0">
                <line
                  x1="1"
                  y1="6"
                  x2="27"
                  y2="6"
                  stroke={MODE_COLORS.ojol_moto}
                  strokeWidth="4.2"
                  strokeLinecap="round"
                />
                <path
                  d="M12.5 3.6 L16 6 L12.5 8.4"
                  fill="none"
                  stroke="#FFFFFF"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{t('modes.ojol_moto')}</span>
            </li>
            <li className="flex items-center gap-2.5">
              <svg width="28" height="12" aria-hidden="true" className="shrink-0">
                <line
                  x1="1"
                  y1="6"
                  x2="27"
                  y2="6"
                  stroke={MODE_COLORS.ojol_car}
                  strokeWidth="4.2"
                  strokeLinecap="round"
                />
                <path
                  d="M12.5 3.6 L16 6 L12.5 8.4"
                  fill="none"
                  stroke="#FFFFFF"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{t('modes.ojol_car')}</span>
            </li>
            <li className="flex items-center gap-2.5">
              <svg width="28" height="10" aria-hidden="true" className="shrink-0">
                <line
                  x1="2"
                  y1="5"
                  x2="26"
                  y2="5"
                  stroke={MODE_COLORS.walk}
                  strokeWidth="2.8"
                  strokeDasharray="0.5 5"
                  strokeLinecap="round"
                />
              </svg>
              <span>{t('modes.walk')}</span>
            </li>

            <li className="my-0.5 flex items-center gap-2.5 border-t border-[#1d2530]/10 pt-2">
              <span className="inline-flex w-[28px] justify-center">
                <span className="h-3.5 w-3.5 rounded-full border-[2.5px] border-[#1d2530] bg-[#fcfbf9]" />
              </span>
              <span>{t('map.interchange')}</span>
            </li>
            <li className="flex items-center gap-2.5">
              <span className="inline-flex w-[28px] justify-center gap-1">
                <span
                  className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-[9px] font-bold text-white"
                  style={{ backgroundColor: PIN_COLORS.origin }}
                >
                  {t('map.startPinLabel')}
                </span>
                <span
                  className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-[9px] font-bold text-white"
                  style={{ backgroundColor: PIN_COLORS.destination }}
                >
                  {t('map.endPinLabel')}
                </span>
              </span>
              <span>
                {t('common.from')} / {t('common.to')}
              </span>
            </li>
          </ul>

          <div className="mt-2.5 flex flex-col gap-1 border-t border-[#1d2530]/10 pt-2">
            <p className="text-[11px] leading-snug text-[#5a6270]">
              {t('map.zoomForLocalRoutes')}
            </p>
            {typeof lineCount === 'number' && typeof stopCount === 'number' && (
              <p className="font-mono text-[10px] font-medium tabular-nums text-[#5a6270]">
                {t('map.networkCount', {
                  lines: lineCount.toLocaleString(localeTag),
                  stops: stopCount.toLocaleString(localeTag),
                })}
              </p>
            )}
          </div>
          </div>,
          document.body,
        )}

      {/* Right-side compact map action buttons (Small Info, Legend, GPS, Reset Jakarta, Zoom +/-) */}
      <div
        className={`absolute right-3 flex flex-col items-center gap-2 transition-opacity duration-200 max-lg:bottom-[calc(var(--dip-map-bottom)+12px)] lg:right-3.5 lg:bottom-5 ${
          homeMode || isSheetCoveringScreen
            ? 'pointer-events-none max-lg:opacity-0'
            : 'pointer-events-auto opacity-100'
        }`}
      >
        {/* Understated small info button for map source */}
        <div className="relative flex items-center">
          {infoOpen && (
            <div
              ref={infoRef}
              role="status"
              className="absolute right-full mr-2 w-[260px] max-w-[calc(100vw-72px)] rounded-2xl border border-[#1d2530]/12 bg-[#fcfbf9] px-3 py-2 text-[11px] leading-snug text-[#5a6270] shadow-[0_4px_14px_rgba(29,37,48,0.12)] lg:bg-[#fcfbf9]/96 lg:backdrop-blur-sm"
            >
              <a
                href="https://openfreemap.org"
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-[#1d2530] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-[#2c5877]"
              >
                OpenFreeMap ©
              </a>
              <p className="m-0 mt-1 text-[10.5px] leading-snug text-[#5a6270]">
                {t('map.privacyNote')}
              </p>
            </div>
          )}
          <button
            ref={infoButtonRef}
            type="button"
            aria-expanded={infoOpen}
            aria-label="OpenFreeMap ©"
            title="OpenFreeMap ©"
            onClick={() => {
              setLegendOpen(false);
              setInfoOpen((open) => !open);
            }}
            className={`relative inline-flex h-7 w-7 items-center justify-center rounded-full border bg-[#fcfbf9]/95 text-[#5a6270] shadow-[0_1px_4px_rgba(29,37,48,0.08)] transition hover:bg-[#e6e2d9]/70 hover:text-[#1d2530] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2c5877] before:absolute before:-inset-2 before:content-[''] lg:before:hidden lg:backdrop-blur-sm ${
              infoOpen ? 'border-[#1d2530]/40 text-[#1d2530]' : 'border-[#1d2530]/10'
            }`}
          >
            <Info className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Legend toggle */}
        <button
          ref={legendButtonRef}
          type="button"
          aria-expanded={legendOpen}
          aria-label={legendOpen ? t('map.legendClose') : t('map.legendOpen')}
          title={legendOpen ? t('map.legendClose') : t('map.legendOpen')}
          onClick={() => {
            setInfoOpen(false);
            setLegendOpen((open) => !open);
          }}
          className={`inline-flex h-11 w-11 items-center justify-center rounded-xl border bg-[#fcfbf9] text-[#1d2530] shadow-[0_2px_8px_rgba(29,37,48,0.08)] transition hover:bg-[#e6e2d9]/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2c5877] lg:h-9 lg:w-9 ${
            legendOpen ? 'border-[#1d2530] bg-[#e6e2d9]/60' : 'border-[#1d2530]/12'
          }`}
        >
          <Layers className="h-[18px] w-[18px] lg:h-4 lg:w-4" />
        </button>

        {/* GPS locate */}
        {onGpsLocate && (
          <button
            type="button"
            aria-label={gpsStatus === 'loading' ? t('map.locating') : t('map.locateMe')}
            title={
              gpsStatus === 'error'
                ? t('errors.gpsUnavailable')
                : gpsStatus === 'loading'
                  ? t('map.locating')
                  : t('map.locateMe')
            }
            disabled={gpsStatus === 'loading'}
            onClick={onGpsLocate}
            className={`inline-flex h-11 w-11 items-center justify-center rounded-xl border bg-[#fcfbf9] shadow-[0_2px_8px_rgba(29,37,48,0.08)] transition hover:bg-[#e6e2d9]/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2c5877] disabled:cursor-wait disabled:opacity-75 lg:h-9 lg:w-9 ${
              gpsStatus === 'error'
                ? 'border-[#c83e37]/45 text-[#9f2222]'
                : 'border-[#1d2530]/12 text-[#1d2530]'
            }`}
          >
            {gpsStatus === 'loading' ? (
              <Loader2 className="h-[18px] w-[18px] animate-spin lg:h-4 lg:w-4" />
            ) : (
              <LocateFixed className="h-[18px] w-[18px] lg:h-4 lg:w-4" />
            )}
          </button>
        )}

        {/* Reset Jakarta framing */}
        <button
          type="button"
          aria-label={t('map.resetView')}
          title={t('map.resetView')}
          onClick={onResetView}
          className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-[#1d2530]/12 bg-[#fcfbf9] text-[#1d2530] shadow-[0_2px_8px_rgba(29,37,48,0.08)] transition hover:bg-[#e6e2d9]/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2c5877] lg:h-9 lg:w-9"
        >
          <Compass className="h-[18px] w-[18px] lg:h-4 lg:w-4" />
        </button>

        {/* Zoom in / out group (shown in WebGL MapLibre mode) */}
        {!isSchematicMode && (
          <div className="flex flex-col overflow-hidden rounded-xl border border-[#1d2530]/12 bg-[#fcfbf9] shadow-[0_2px_8px_rgba(29,37,48,0.08)]">
            <button
              type="button"
              aria-label={t('map.zoomIn')}
              title={t('map.zoomIn')}
              onClick={onZoomIn}
              className="inline-flex h-11 w-11 items-center justify-center border-b border-[#1d2530]/10 text-[#1d2530] transition hover:bg-[#e6e2d9]/60 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-[#2c5877] lg:h-9 lg:w-9"
            >
              <Plus className="h-[18px] w-[18px] lg:h-4 lg:w-4" />
            </button>
            <button
              type="button"
              aria-label={t('map.zoomOut')}
              title={t('map.zoomOut')}
              onClick={onZoomOut}
              className="inline-flex h-11 w-11 items-center justify-center text-[#1d2530] transition hover:bg-[#e6e2d9]/60 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-[#2c5877] lg:h-9 lg:w-9"
            >
              <Minus className="h-[18px] w-[18px] lg:h-4 lg:w-4" />
            </button>
          </div>
        )}
      </div>

      {/* Subtle status pill when schematic fallback is active */}
      {!homeMode && isSchematicMode && (
        <div className="pointer-events-auto absolute max-lg:left-3 max-lg:top-[156px] lg:left-[calc(var(--dip-map-left)+16px)] lg:top-4">
          <div
            title={t('map.fallbackMapNotice')}
            className="inline-flex items-center gap-2 rounded-full border border-[#1d2530]/15 bg-[#fcfbf9]/95 px-3 py-1.5 text-xs font-medium text-[#3F4752] shadow-[0_2px_8px_rgba(29,37,48,0.08)]"
          >
            <span>{t('map.fallbackMapTitle')}</span>
            {onRetryTiles && (
              <button
                type="button"
                aria-label={t('map.fallbackMapNotice')}
                onClick={onRetryTiles}
                className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[#e6e2d9] text-[#1d2530] transition hover:bg-[#dbd6ca] focus-visible:outline-2 focus-visible:outline-[#2c5877]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export const MapControls = memo(MapControlsComponent);
