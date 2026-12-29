import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Cloud,
  CloudOff,
  CloudRain,
  Droplets,
  RefreshCw,
  Sun,
  Waves,
  WifiOff,
  X,
} from 'lucide-react';
import type { LiveContext } from '../../types';

export interface LiveContextPillProps {
  context: LiveContext | null;
  loading: boolean;
  autoLiveRain: boolean;
  onToggleAutoLiveRain: (next: boolean) => void;
  onRefresh: () => void;
  compact?: boolean;
}

function formatObservedTime(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed.replace(' ', 'T'));
  if (Number.isFinite(parsed)) {
    const shifted = new Date(parsed + 7 * 3600 * 1000);
    const hh = String(shifted.getUTCHours()).padStart(2, '0');
    const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm} WIB`;
  }
  return trimmed.slice(0, 16);
}

function localizeCondition(condition: string, isId: boolean): string {
  const cleaned = condition.trim();
  if (!cleaned || !isId) return cleaned;
  const lower = cleaned.toLowerCase();
  if (lower.includes('thunderstorm')) return 'Hujan petir';
  if (lower.includes('heavy rain')) return 'Hujan lebat';
  if (lower.includes('moderate rain')) return 'Hujan sedang';
  if (lower.includes('light rain')) return 'Hujan ringan';
  if (lower.includes('rain') || lower.includes('shower')) return 'Hujan';
  if (lower.includes('mostly cloudy')) return 'Berawan tebal';
  if (lower.includes('partly cloudy')) return 'Cerah berawan';
  if (lower.includes('overcast')) return 'Mendung';
  if (lower.includes('cloudy')) return 'Berawan';
  if (lower.includes('clear') || lower.includes('sunny')) return 'Cerah';
  if (lower.includes('haze') || lower.includes('mist') || lower.includes('fog')) return 'Berkabut';
  return cleaned;
}

function shortenCondition(condition: string, isId: boolean): string {
  const localized = localizeCondition(condition, isId);
  if (!localized) return '';
  if (localized.length <= 16) return localized;
  const lower = localized.toLowerCase();
  if (lower.includes('hujan lebat') || lower.includes('heavy rain')) return isId ? 'Hujan lebat' : 'Heavy rain';
  if (lower.includes('hujan ringan') || lower.includes('light rain')) return isId ? 'Hujan ringan' : 'Light rain';
  if (lower.includes('hujan') || lower.includes('rain')) return isId ? 'Hujan' : 'Rain';
  if (lower.includes('berawan tebal') || lower.includes('mostly cloudy')) return isId ? 'Berawan' : 'Cloudy';
  if (lower.includes('cerah berawan') || lower.includes('partly cloudy')) return isId ? 'Cerah berawan' : 'Pt. cloudy';
  if (lower.includes('berawan') || lower.includes('cloudy')) return isId ? 'Berawan' : 'Cloudy';
  if (lower.includes('cerah') || lower.includes('clear')) return isId ? 'Cerah' : 'Clear';
  return localized.slice(0, 15).trim();
}

export function LiveContextPill({
  context,
  loading,
  autoLiveRain,
  onToggleAutoLiveRain,
  onRefresh,
  compact = false,
}: LiveContextPillProps) {
  const { t, i18n } = useTranslation();
  const isId = i18n.language === 'id';
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; width: number }>({
    top: 120,
    left: 12,
    width: 296,
  });

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const width = Math.min(304, vw - margin * 2);

    let left = rect.left;
    if (left + width > vw - margin) {
      left = Math.max(margin, vw - margin - width);
    }
    if (left < margin) left = margin;

    const estHeight = 320;
    const openAbove = rect.bottom + 8 + estHeight > vh - margin && rect.top - 8 > estHeight * 0.65;
    const top = openAbove
      ? Math.max(margin, rect.top - Math.min(estHeight, rect.top - margin) - 6)
      : Math.min(vh - margin - 180, rect.bottom + 6);

    setPopoverPos({
      top: Math.round(top),
      left: Math.round(left),
      width: Math.round(width),
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        popoverRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onViewportChange = () => updatePosition();

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open]);

  const weather = context?.weather?.available ? context.weather : null;
  const floods = context?.floods?.available ? context.floods : null;
  const floodCount = floods?.activeCount ?? 0;
  const isOffline = !context || (context.source === 'offline' && !weather && !floods);
  const isRaining = Boolean(weather?.isRaining);
  const isHeavyRain = Boolean(weather?.isHeavyRain);

  const weatherLabel = weather
    ? weather.tempC !== null && Number.isFinite(weather.tempC)
      ? isHeavyRain
        ? `${t('dipml.live.heavyRainLabel')} ${Math.round(weather.tempC)}°C`
        : isRaining
          ? `${t('dipml.live.rainLabel')} ${Math.round(weather.tempC)}°C`
          : t('dipml.live.weatherPill', {
              condition: shortenCondition(weather.condition, isId),
              temp: Math.round(weather.tempC),
            })
      : t('dipml.live.weatherPillNoTemp', {
          condition: shortenCondition(weather.condition, isId),
        })
    : loading
      ? t('dipml.live.loading')
      : compact || floods
        ? t('dipml.live.offlineShort')
        : t('dipml.live.offlinePill');

  const pillTone = isHeavyRain
    ? 'border-[#b45309]/35 bg-[#faeedc] text-[#8a4a04] hover:bg-[#f5e3c6]'
    : isRaining
      ? 'border-accent/35 bg-[#e6eef3] text-[#1d4058] hover:bg-[#d8e5ee]'
      : !weather && !loading
        ? 'border-line bg-paper text-muted hover:bg-surface/75'
        : 'border-line bg-card/96 text-ink hover:bg-surface/65';

  const sourceLabel =
    context?.source === 'backend'
      ? t('dipml.live.sourceBackend')
      : context?.source === 'direct'
        ? t('dipml.live.sourceDirect')
        : t('dipml.live.sourceOffline');

  const observedText = formatObservedTime(weather?.observedAt ?? null);
  const fetchedText = formatObservedTime(context?.fetchedAt ?? null);

  const WeatherIcon = isOffline
    ? WifiOff
    : !weather && !loading
      ? CloudOff
      : isRaining
        ? CloudRain
        : weather?.condition.toLowerCase().includes('clear') ||
            weather?.condition.toLowerCase().includes('cerah')
          ? Sun
          : Cloud;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('dipml.live.ariaLabel')}
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-semibold leading-none transition-colors duration-150 min-h-[44px] lg:min-h-[32px] lg:text-[12px] ${pillTone}`}
        style={{ boxShadow: compact ? 'var(--shadow-float)' : undefined }}
      >
        <WeatherIcon
          className={`h-3.5 w-3.5 shrink-0 ${
            isHeavyRain
              ? 'text-[#8a4a04]'
              : isRaining
                ? 'text-accent'
                : isOffline
                  ? 'text-muted'
                  : 'text-muted'
          }`}
          aria-hidden="true"
        />

        <span className="truncate tabular-nums">
          {!compact && weather ? 'Jakarta · ' : ''}
          {weatherLabel}
          {!compact && weather && isRaining ? ` · ${t('dipml.live.weatherProvider')}` : ''}
        </span>

        {floodCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-danger-bg px-1.5 py-0.5 text-[10.5px] font-bold text-danger tabular-nums">
            <Waves className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>
              {compact
                ? t('dipml.live.floodShort', { count: floodCount })
                : t('dipml.live.floodCount', { count: floodCount })}
            </span>
          </span>
        )}
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t('dipml.live.popoverTitle')}
            style={{
              top: `${popoverPos.top}px`,
              left: `${popoverPos.left}px`,
              width: `${popoverPos.width}px`,
              boxShadow: 'var(--shadow-panel)',
            }}
            className="fixed z-50 flex flex-col gap-3 rounded-[14px] border border-line bg-card p-3.5 text-ink"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-[13.5px] font-bold leading-snug text-ink">
                  {t('dipml.live.popoverTitle')}
                </h3>
                <p className="text-[11px] font-medium text-muted">
                  {sourceLabel}
                  {fetchedText ? ` · ${fetchedText}` : ''}
                </p>
              </div>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setOpen(false)}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-muted transition-colors hover:bg-surface hover:text-ink lg:h-8 lg:w-8"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Weather section */}
            <div className="flex flex-col gap-1 rounded-[10px] border border-line bg-paper p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                  {t('dipml.live.weatherSection')} · BMKG
                </span>
                {observedText && (
                  <span className="tabular-nums text-[10.5px] font-medium text-muted">
                    {t('dipml.live.observedAt', { time: observedText })}
                  </span>
                )}
              </div>

              {weather ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-bold text-ink">
                      {weather.areaName || 'Jakarta'}
                    </span>
                    {weather.tempC !== null && Number.isFinite(weather.tempC) && (
                      <span className="tabular-nums font-mono-code text-[13px] font-bold text-ink">
                        {Math.round(weather.tempC)}°C
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-muted">
                    <span>{localizeCondition(weather.condition, isId)}</span>
                    {weather.humidityPct !== null && Number.isFinite(weather.humidityPct) && (
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Droplets className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>{t('dipml.live.humidity', { pct: Math.round(weather.humidityPct) })}</span>
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <p className="text-[12px] leading-snug text-muted">
                  {isOffline ? t('dipml.live.offlineDetail') : t('dipml.live.weatherUnavailable')}
                </p>
              )}
            </div>

            {/* PetaBencana floods section */}
            <div className="flex flex-col gap-1 rounded-[10px] border border-line bg-paper p-2.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                {t('dipml.live.floodSection')} · PetaBencana.id
              </span>
              {floods ? (
                floodCount > 0 ? (
                  <div className="flex flex-col gap-1">
                    <p className="text-[12px] font-semibold text-danger tabular-nums">
                      {t('dipml.live.floodActive', {
                        count: floodCount,
                        severity: t(`dipml.severity.${floods.maxSeverity}`),
                      })}
                    </p>
                    <ul className="flex flex-col gap-0.5 text-[11.5px] text-muted">
                      {floods.zones.slice(0, 3).map((zone) => (
                        <li key={zone.id} className="truncate">
                          · {zone.name}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-[12px] leading-snug text-ok">
                    {t('dipml.live.floodNone')}
                  </p>
                )
              ) : (
                <p className="text-[12px] leading-snug text-muted">
                  {t('dipml.live.floodUnavailable')}
                </p>
              )}
            </div>

            {/* Auto-adjust live rain switch */}
            <div className="flex items-center justify-between gap-3 rounded-[10px] border border-line bg-card px-2.5 py-2">
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold text-ink">
                  {t('dipml.live.autoRainLabel')}
                </div>
                <div className="text-[11px] leading-snug text-muted">
                  {t('dipml.live.autoRainHint')}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={autoLiveRain}
                aria-label={t('dipml.live.autoRainLabel')}
                onClick={() => onToggleAutoLiveRain(!autoLiveRain)}
                className={`relative inline-flex h-[44px] w-[52px] shrink-0 items-center justify-center rounded-full lg:h-7 lg:w-12 ${
                  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`relative block h-6 w-11 rounded-full transition-colors duration-150 ${
                    autoLiveRain ? 'bg-accent' : 'bg-line-strong'
                  }`}
                >
                  <span
                    className={`absolute left-0 top-0.5 h-5 w-5 rounded-full bg-card shadow transition-transform duration-150 ${
                      autoLiveRain ? 'translate-x-[22px]' : 'translate-x-0.5'
                    }`}
                  />
                </span>
              </button>
            </div>

            {/* Refresh + credits */}
            <div className="flex items-center justify-between gap-2 border-t border-line pt-2.5">
              <p className="min-w-0 text-[10.5px] leading-snug text-muted">
                {t('dipml.live.credits')}
              </p>
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[10px] border border-line-strong bg-paper px-3 text-[12px] font-semibold text-ink transition-colors hover:bg-surface disabled:opacity-60 lg:min-h-[32px] lg:px-2.5"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 shrink-0 ${loading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{loading ? t('dipml.live.refreshing') : t('dipml.live.refresh')}</span>
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
