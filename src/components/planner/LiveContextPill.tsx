import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Cloud,
  CloudOff,
  CloudRain,
  Droplets,
  Moon,
  RefreshCw,
  Sun,
  Waves,
  X,
} from 'lucide-react';
import type { LiveContext } from '../../types';
import {
  WeatherAtmosphere,
  resolveJakartaHour,
  resolveWeatherMood,
} from './WeatherAtmosphere';

export interface LiveContextPillProps {
  context: LiveContext | null;
  loading: boolean;
  autoLiveRain: boolean;
  onToggleAutoLiveRain: (next: boolean) => void;
  onRefresh: () => void;
  compact?: boolean;
}

function formatObservedClock(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const localMatch = trimmed.match(/^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/);
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  if (localMatch && !hasTz) {
    return `${localMatch[1]}:${localMatch[2]}`;
  }
  const parsed = Date.parse(trimmed.replace(' ', 'T'));
  if (Number.isFinite(parsed)) {
    const shifted = new Date(parsed + 7 * 3600 * 1000);
    return `${String(shifted.getUTCHours()).padStart(2, '0')}:${String(shifted.getUTCMinutes()).padStart(2, '0')}`;
  }
  return trimmed.slice(0, 5);
}

function localizeCondition(condition: string, isId: boolean): string {
  const cleaned = condition.trim();
  if (!cleaned || !isId) return cleaned;
  const lower = cleaned.toLowerCase();
  if (lower.includes('thunderstorm') || lower.includes('thunder')) return 'Hujan petir';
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
  if (localized.length <= 14) return localized;
  const lower = localized.toLowerCase();
  if (lower.includes('hujan petir') || lower.includes('thunder')) return isId ? 'Petir' : 'Storm';
  if (lower.includes('hujan lebat') || lower.includes('heavy rain')) return isId ? 'Hujan lebat' : 'Heavy rain';
  if (lower.includes('hujan ringan') || lower.includes('light rain')) return isId ? 'Gerimis' : 'Light rain';
  if (lower.includes('hujan') || lower.includes('rain')) return isId ? 'Hujan' : 'Rain';
  if (lower.includes('berawan tebal') || lower.includes('mostly cloudy')) return isId ? 'Berawan' : 'Cloudy';
  if (lower.includes('cerah berawan') || lower.includes('partly cloudy')) return isId ? 'Berawan' : 'Pt. cloudy';
  if (lower.includes('berawan') || lower.includes('cloudy')) return isId ? 'Berawan' : 'Cloudy';
  if (lower.includes('cerah') || lower.includes('clear')) return isId ? 'Cerah' : 'Clear';
  return localized.slice(0, 12).trim();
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
    width: 310,
  });

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const width = Math.min(312, vw - margin * 2);

    let left = rect.left;
    if (left + width > vw - margin) {
      left = Math.max(margin, vw - margin - width);
    }
    if (left < margin) left = margin;

    const estHeight = 312;
    const openAbove = rect.bottom + 8 + estHeight > vh - margin && rect.top - 8 > estHeight * 0.65;
    const top = openAbove
      ? Math.max(margin, rect.top - Math.min(estHeight, rect.top - margin) - 6)
      : Math.min(vh - margin - 240, rect.bottom + 6);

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
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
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
  const isRaining = Boolean(weather?.isRaining);
  const isHeavyRain = Boolean(weather?.isHeavyRain);

  const jakartaHour = resolveJakartaHour(weather?.observedAt, context?.fetchedAt);
  const mood = resolveWeatherMood({
    available: Boolean(weather),
    weatherCode: weather?.weatherCode ?? null,
    condition: weather?.condition ?? '',
    isRaining,
    isHeavyRain,
    jakartaHour,
  });

  const observedClock =
    formatObservedClock(weather?.observedAt ?? null) ??
    formatObservedClock(context?.fetchedAt ?? null);

  const tempRounded =
    weather && weather.tempC !== null && Number.isFinite(weather.tempC)
      ? Math.round(weather.tempC)
      : null;

  const pillText = weather
    ? compact
      ? tempRounded !== null
        ? `${tempRounded}°`
        : shortenCondition(weather.condition, isId)
      : tempRounded !== null
        ? `${shortenCondition(weather.condition, isId)} ${tempRounded}°`
        : shortenCondition(weather.condition, isId)
    : loading
      ? t('dipml.live.loading')
      : t('dipml.live.offlineShort');

  const pillTone =
    floodCount > 0
      ? 'border-[#b93a32]/30 bg-[#f9e6e5] text-[#8f1f1f] hover:bg-[#f2d6d5]'
      : isHeavyRain
        ? 'border-[#b45309]/35 bg-[#faeedc] text-[#8a4a04] hover:bg-[#f5e3c6]'
        : isRaining
          ? 'border-accent/35 bg-[#e6eef3] text-[#1d4058] hover:bg-[#d8e5ee]'
          : !weather && !loading
            ? 'border-line bg-paper text-muted hover:bg-surface/75'
            : 'border-line bg-card/96 text-ink hover:bg-surface/65';

  const statusDotColor =
    floodCount > 0
      ? 'bg-[#c83e37]'
      : isHeavyRain
        ? 'bg-[#b45309]'
        : isRaining
          ? 'bg-[#2c5877]'
          : weather
            ? 'bg-[#10b981]'
            : 'bg-muted/60';

  const PillIcon = !weather && !loading
    ? CloudOff
    : isRaining
      ? CloudRain
      : mood === 'clear_night'
        ? Moon
        : mood === 'clear_day'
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
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotColor}`} aria-hidden="true" />
        <PillIcon className="h-3.5 w-3.5 shrink-0 opacity-85" aria-hidden="true" />
        <span className="font-num truncate">{pillText}</span>
        {floodCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#b93a32]/14 px-1.5 py-0.5 text-[10.5px] font-bold text-[#9f2222] tabular-nums">
            <Waves className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{floodCount}</span>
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
              boxShadow: '0 18px 46px rgba(10, 20, 36, 0.34), 0 2px 10px rgba(10, 20, 36, 0.18)',
            }}
            className="fixed z-50 overflow-hidden rounded-[22px] border border-white/25 bg-[#1a2b40] text-white"
          >
            {/* Living atmospheric canvas background */}
            <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[22px]">
              <WeatherAtmosphere mood={mood} />
            </div>

            {/* Subtle top glass specular rim */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-white/10 via-white/55 to-white/15"
            />

            {/* Foreground crisp glass content */}
            <div className="relative z-10 flex flex-col gap-3 p-4">
              {/* Top bar: Location + sleek circular Refresh | Time + sleek circular Close */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="truncate text-[14px] font-bold tracking-[-0.01em] text-white drop-shadow-[0_1px_3px_rgba(6,18,38,0.55)]">
                    {weather?.areaName || t('dipml.live.defaultCity')}
                  </h3>
                  <button
                    type="button"
                    onClick={onRefresh}
                    disabled={loading}
                    aria-label={t('dipml.live.refresh')}
                    title={t('dipml.live.refresh')}
                    className="relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/25 bg-white/18 text-white backdrop-blur-md transition-colors hover:bg-white/28 disabled:opacity-60 before:absolute before:-inset-2 before:content-['']"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 shrink-0 ${loading ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                  </button>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {observedClock && (
                    <span className="font-num whitespace-nowrap text-[11.5px] font-semibold text-white/95 drop-shadow-[0_1px_3px_rgba(6,18,38,0.58)]">
                      {observedClock}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={t('common.close')}
                    onClick={() => setOpen(false)}
                    className="relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/24 bg-black/22 text-white/95 backdrop-blur-md transition-colors hover:bg-black/36 before:absolute before:-inset-2 before:content-['']"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {/* Hero temperature + condition + frosted humidity pill */}
              <div className="flex items-end justify-between gap-3 py-1">
                {weather ? (
                  <>
                    <div className="flex flex-col gap-0.5">
                      <div className="font-num text-[54px] font-extrabold leading-[0.94] tracking-[-0.045em] text-white drop-shadow-[0_3px_12px_rgba(6,16,32,0.34)]">
                        {tempRounded !== null ? `${tempRounded}°` : '--°'}
                      </div>
                      <p className="mt-1 text-[14.5px] font-bold tracking-[-0.01em] text-white/96 drop-shadow-[0_1px_3px_rgba(0,0,0,0.28)]">
                        {localizeCondition(weather.condition, isId)}
                      </p>
                    </div>

                    {weather.humidityPct !== null && Number.isFinite(weather.humidityPct) && (
                      <div className="mb-1 inline-flex shrink-0 items-center gap-1 rounded-full border border-white/25 bg-white/18 px-2.5 py-1 text-[12px] font-semibold text-white backdrop-blur-md">
                        <Droplets className="h-3.5 w-3.5 shrink-0 text-white/92" aria-hidden="true" />
                        <span className="font-num">{Math.round(weather.humidityPct)}%</span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex flex-col gap-1 py-2">
                    <div className="font-num text-[34px] font-extrabold leading-none tracking-[-0.03em] text-white/92">
                      --°
                    </div>
                    <p className="text-[13.5px] font-semibold text-white/88">
                      {t('dipml.live.weatherUnavailableShort')}
                    </p>
                  </div>
                )}
              </div>

              {/* Frosted Flood Status Strip */}
              <div
                className={`flex flex-col gap-1 rounded-[14px] border px-3 py-2.5 backdrop-blur-md ${
                  floodCount > 0
                    ? 'border-[#fca5a5]/45 bg-[#9f2222]/45'
                    : 'border-white/24 bg-black/18'
                }`}
              >
                {floods ? (
                  floodCount > 0 ? (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-2 text-[12.5px] font-bold text-white">
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full bg-[#fb7185] ring-2 ring-[#fb7185]/35 shadow-[0_0_9px_rgba(251,113,133,0.9)]"
                            aria-hidden="true"
                          />
                          <span className="tabular-nums">
                            {t('dipml.live.floodActiveShort', { count: floodCount })}
                          </span>
                        </span>
                        <span className="rounded-full bg-white/18 px-2 py-0.5 text-[10.5px] font-bold text-white">
                          {t(`dipml.severity.${floods.maxSeverity}`)}
                        </span>
                      </div>
                      <p className="truncate pl-4 text-[11.5px] font-medium text-white/88">
                        {floods.zones
                          .slice(0, 2)
                          .map((z) => z.name)
                          .join(' · ')}
                      </p>
                    </>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2 text-[12.5px] font-bold text-white">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full bg-[#34d399] ring-2 ring-[#34d399]/35 shadow-[0_0_10px_rgba(52,211,153,0.95)]"
                          aria-hidden="true"
                        />
                        <span>{t('dipml.live.allDry')}</span>
                      </span>
                      <span className="text-[11px] font-medium text-white/88">
                        {t('dipml.live.noFloods24h')}
                      </span>
                    </div>
                  )
                ) : (
                  <div className="flex items-center gap-2 text-[12px] font-medium text-white/85">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-white/45" aria-hidden="true" />
                    <span>{t('dipml.live.floodUnavailableShort')}</span>
                  </div>
                )}
              </div>

              {/* Frosted Auto Rain Boost toggle */}
              <div className="flex items-center justify-between gap-3 rounded-[14px] border border-white/24 bg-black/18 px-3 py-2 backdrop-blur-md">
                <span className="text-[12.5px] font-semibold text-white">
                  {t('dipml.live.autoRainBoost')}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoLiveRain}
                  aria-label={t('dipml.live.autoRainBoost')}
                  onClick={() => onToggleAutoLiveRain(!autoLiveRain)}
                  className="relative inline-flex h-7 w-12 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white before:absolute before:-inset-y-2 before:-inset-x-1 before:content-['']"
                >
                  <span
                    aria-hidden="true"
                    className={`relative block h-6 w-11 rounded-full border border-white/25 transition-colors duration-150 ${
                      autoLiveRain ? 'bg-[#38bdf8]/85' : 'bg-black/30'
                    }`}
                  >
                    <span
                      className={`absolute left-0 top-[1px] h-5 w-5 rounded-full bg-white shadow transition-transform duration-150 ${
                        autoLiveRain ? 'translate-x-[21px]' : 'translate-x-[1px]'
                      }`}
                    />
                  </span>
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
