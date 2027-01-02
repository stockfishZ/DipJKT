import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  Check,
  CheckCircle2,
  Clock,
  CloudRain,
  Compass,
  Copy,
  Flag,
  Footprints,
  Hand,
  Moon,
  Repeat2,
  TrainFront,
  Waves,
  X,
} from 'lucide-react';
import { formatPlaceDisplayName } from '../../data/places';
import { LINE_BY_ID } from '../../data/transitNetwork';
import { formatDistanceShort, formatIdrShort } from '../../engine/geo';
import type {
  JakartaRegionId,
  Lang,
  LiveContext,
  LocalizedText,
  LocalWeatherVoteMap,
  RouteEndpoint,
  RouteLeg,
  RouteOption,
} from '../../types';
import { LiveWeatherCard, type WeatherVotePayload } from './LiveContextPill';
import { ModeBadge } from './ModeBadge';
import { RouteConditionsStrip } from './RouteConditionsStrip';

export type WeatherUpdateNoticeTone =
  | 'changed'
  | 'rain_delays_off'
  | 'still_best'
  | 'accurate_ack'
  | 'reverted_same';

export interface WeatherUpdateNotice {
  id: string;
  tone: WeatherUpdateNoticeTone;
  message: string;
  /** Optional short secondary note (e.g., offline device-only confirmation). */
  detail?: string;
  /** Optional override for the inline action label. */
  actionLabel?: string;
}

export interface WeatherNoticeBannerProps {
  notice: WeatherUpdateNotice;
  onDismiss?: () => void;
  /** Only rendered in RouteDetail when tone === 'changed'. */
  onSeeOptions?: () => void;
  /** Rendered when tone === 'rain_delays_off'. */
  onEnableRainDelays?: () => void;
}

export function WeatherNoticeBanner({
  notice,
  onDismiss,
  onSeeOptions,
  onEnableRainDelays,
}: WeatherNoticeBannerProps) {
  const { t } = useTranslation();

  const toneClasses =
    notice.tone === 'changed'
      ? 'border-accent/25 bg-[#eaf1f5] text-ink'
      : notice.tone === 'rain_delays_off'
        ? 'border-warn/30 bg-warn-bg text-warn'
        : 'border-ok/25 bg-ok-bg text-ok';

  const icon =
    notice.tone === 'changed' ? (
      <ArrowUpDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
    ) : notice.tone === 'rain_delays_off' ? (
      <CloudRain className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" aria-hidden="true" />
    ) : (
      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />
    );

  const showSeeOptions = notice.tone === 'changed' && Boolean(onSeeOptions);
  const showTurnOn = notice.tone === 'rain_delays_off' && Boolean(onEnableRainDelays);

  return (
    <motion.div
      key={notice.id}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      className={`flex items-start justify-between gap-2 rounded-[12px] border px-3 py-2 text-[12px] leading-snug ${toneClasses}`}
    >
      <div className="flex min-w-0 items-start gap-2">
        {icon}
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-semibold">{notice.message}</span>
          {notice.detail && (
            <span className="text-[11px] font-medium opacity-80">{notice.detail}</span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {showSeeOptions && (
          <button
            type="button"
            onClick={onSeeOptions}
            className="relative whitespace-nowrap font-bold text-accent transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent before:absolute before:-inset-y-2 before:-inset-x-1 before:content-['']"
          >
            {notice.actionLabel ?? t('dipml.notice.seeOptions')}
          </button>
        )}
        {showTurnOn && (
          <button
            type="button"
            onClick={onEnableRainDelays}
            className="relative whitespace-nowrap rounded-full border border-warn/35 bg-white/75 px-2.5 py-0.5 text-[11.5px] font-bold text-warn transition-colors hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-warn before:absolute before:-inset-y-2 before:-inset-x-1 before:content-['']"
          >
            {notice.actionLabel ?? t('dipml.notice.turnOn')}
          </button>
        )}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t('dipml.notice.dismiss')}
            className="relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full opacity-75 transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current before:absolute before:-inset-2 before:content-['']"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </motion.div>
  );
}

export interface RouteDetailProps {
  route: RouteOption;
  originLabel: string;
  destinationLabel: string;
  conflictNotes: LocalizedText[];
  isAfterHours: boolean;
  lang: Lang;
  onBack: () => void;
  onOpenReport: (route: RouteOption) => void;
  onToast?: (message: string) => void;
  liveContext?: LiveContext | null;
  liveContextLoading?: boolean;
  autoLiveRain?: boolean;
  onToggleAutoLiveRain?: (next: boolean) => void;
  onRefreshLiveContext?: () => void;
  origin?: RouteEndpoint | null;
  destination?: RouteEndpoint | null;
  origPreferredKota?: JakartaRegionId;
  destPreferredKota?: JakartaRegionId;
  departureHour?: number | null;
  hasCustomDepartureHour?: boolean;
  weatherVotes?: LocalWeatherVoteMap;
  onVoteWeather?: (payload: WeatherVotePayload) => void;
  onUndoWeatherVote?: (kecamatanId: string) => void;
  weatherNotice?: WeatherUpdateNotice | null;
  onDismissWeatherNotice?: () => void;
  onEnableRainDelays?: () => void;
  /** Stable key for RouteConditionsStrip so silent route ID migrations never remount it. */
  pinnedKey?: string;
  /** Pause embedded weather canvas when parent sheet is collapsed. */
  weatherPaused?: boolean;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function GojekMark() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        d="M7.57 17.67A7.2 7.2 0 1 1 16.43 17.67"
        stroke="currentColor"
        strokeWidth="3.6"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2.9" fill="currentColor" />
    </svg>
  );
}

function GrabMark() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        d="M18.2 7.2A8 8 0 1 0 19.8 12H13"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M15.32 9.36A4.4 4.4 0 1 0 15.32 14.64"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  );
}

function isSafeRideDeepLink(url: string): boolean {
  return url.startsWith('gojek://') || url.startsWith('grab://');
}

function isDesktopPointer(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (
    Boolean(window.matchMedia?.('(pointer: fine)').matches) &&
    !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  );
}

function formatDurationRange(dur: [number, number], exactText: (min: number) => string, rangeText: (min: number, max: number) => string): string {
  const [min, max] = dur;
  if (min === max) return exactText(min);
  return rangeText(min, max);
}

function formatFareRange(fare: [number, number], freeLabel: string): string {
  const [min, max] = fare;
  if (min === 0 && max === 0) return freeLabel;
  if (min === max) return formatIdrShort(min);
  return `${formatIdrShort(min)}–${formatIdrShort(max).replace(/^Rp/, '')}`;
}

export function RouteDetail({
  route,
  originLabel,
  destinationLabel,
  conflictNotes,
  isAfterHours,
  lang,
  onBack,
  onOpenReport,
  onToast,
  liveContext = null,
  liveContextLoading = false,
  autoLiveRain = true,
  onToggleAutoLiveRain,
  onRefreshLiveContext,
  origin = null,
  destination = null,
  origPreferredKota,
  destPreferredKota,
  departureHour = null,
  hasCustomDepartureHour,
  weatherVotes,
  onVoteWeather,
  onUndoWeatherVote,
  weatherNotice = null,
  onDismissWeatherNotice,
  onEnableRainDelays,
  pinnedKey,
  weatherPaused = false,
}: RouteDetailProps) {
  const { t } = useTranslation();
  const [copiedLegId, setCopiedLegId] = useState<string | null>(null);
  const [handoffLegId, setHandoffLegId] = useState<string | null>(null);
  const [handoffFeedback, setHandoffFeedback] = useState<{
    legId: string;
    app: 'Gojek' | 'Grab';
    message: string;
  } | null>(null);
  const handoffTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (handoffTimerRef.current !== null) {
        window.clearTimeout(handoffTimerRef.current);
      }
    };
  }, []);

  const displayOriginLabel = formatPlaceDisplayName(originLabel, lang);
  const displayDestinationLabel = formatPlaceDisplayName(destinationLabel, lang);

  const [minDur, maxDur] = route.totalDurationMin;
  const durationText = minDur === maxDur ? `${minDur}` : `${minDur}–${maxDur}`;

  const [minFare, maxFare] = route.totalFareIdr;
  const fareText =
    minFare === maxFare
      ? formatIdrShort(minFare)
      : `${formatIdrShort(minFare)}–${formatIdrShort(maxFare).replace(/^Rp/, '')}`;

  const walkText =
    route.totalWalkMeters < 1000
      ? t('routeCard.walkDistance', { meters: Math.round(route.totalWalkMeters) })
      : t('routeCard.walkKm', { km: (route.totalWalkMeters / 1000).toFixed(1) });

  const transferText =
    route.transfers === 0
      ? t('routeCard.transfersZero')
      : t('routeCard.transfers', { count: route.transfers });

  const isBestMatch = route.tier === 'best_match' && route.violations.length === 0;
  const hasClosedLeg = route.legs.some((leg) => leg.closedWarning);
  const hasAnyRoadDisruption = Boolean(
    route.dipml &&
      (route.dipml.addedMinutes > 0 ||
        route.dipml.rainAdjusted ||
        route.dipml.cfdAffected ||
        (route.dipml.floodSeverity && route.dipml.floodSeverity !== 'unknown')),
  );

  const handleCopyStop = async (leg: RouteLeg, text: string) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedLegId(leg.id);
      onToast?.(t('routeDetail.copiedStopName'));
      window.setTimeout(() => {
        setCopiedLegId((prev) => (prev === leg.id ? null : prev));
      }, 2000);
    } else {
      onToast?.(t('errors.clipboardFailed'));
    }
  };

  const handleOpenRideApp = async (leg: RouteLeg, app: 'Gojek' | 'Grab', url: string) => {
    if (!isSafeRideDeepLink(url)) return;
    const target = leg.deepLink?.targetLabel || leg.toName;
    await copyTextSafe(target);
    const displayAppTarget = formatPlaceDisplayName(target, lang);
    const desktop = isDesktopPointer();
    const message = desktop
      ? t('routeDetail.rideHandoffDesktopHint', { app, target: displayAppTarget })
      : t('routeDetail.rideHandoffCopied', { app });

    if (handoffTimerRef.current !== null) {
      window.clearTimeout(handoffTimerRef.current);
    }
    if (!desktop) {
      setHandoffLegId(leg.id);
    }
    setHandoffFeedback({ legId: leg.id, app, message });
    handoffTimerRef.current = window.setTimeout(() => {
      setHandoffFeedback((prev) => (prev?.legId === leg.id ? null : prev));
      handoffTimerRef.current = null;
    }, 3500);

    if (!desktop) {
      window.location.href = url;
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, x: 8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.18, ease: [0.2, 0.8, 0.2, 1] }}
      className="flex flex-col gap-4"
    >
      {/* Back button */}
      <button
        type="button"
        onClick={onBack}
        className="inline-flex min-h-[44px] w-fit items-center gap-1.5 rounded-[10px] px-2 text-[13px] font-semibold text-accent transition-colors duration-150 hover:bg-surface/65 lg:min-h-[34px]"
      >
        <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{t('routeDetail.backToResults')}</span>
      </button>

      {/* Summary card */}
      <section className="rounded-[14px] border border-line bg-paper p-3.5" aria-labelledby="route-detail-heading">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="route-detail-heading" className="sr-only">
              {t('routeDetail.summaryTitle')}
            </h2>
            <p className="m-0 truncate text-[12px] font-medium text-muted">
              {displayOriginLabel} → {displayDestinationLabel}
            </p>
            <div className="mt-1.5 flex items-baseline gap-1.5">
              <span className="font-num text-[30px] font-extrabold leading-none tracking-[-0.03em] text-ink">
                {durationText}
              </span>
              <span className="text-[14px] font-semibold text-muted">
                {t('routeCard.minUnit')}
              </span>
            </div>
          </div>

          <div className="shrink-0 text-right">
            <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
              {t('routeCard.fareRange')}
            </div>
            <div className="mt-1 font-num text-[19px] font-bold leading-none tracking-[-0.02em] text-ink">
              {fareText}
            </div>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] font-medium text-muted">
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Footprints className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{walkText}</span>
          </span>
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Repeat2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{transferText}</span>
          </span>
        </div>

        {/* Rule match / violations list */}
        <div className="mt-3 border-t border-line pt-2.5">
          {isBestMatch ? (
            <div className="inline-flex items-center gap-1.5 rounded-full bg-ok-bg px-2.5 py-1 text-[12px] font-semibold text-ok">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('rules.fitsAll')}</span>
            </div>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {route.violations.map((v, idx) => (
                <li
                  key={`${v.rule}-${idx}`}
                  className={`flex items-start gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px] font-semibold leading-snug ${
                    v.severity === 'hard'
                      ? 'bg-danger-bg text-danger'
                      : 'bg-warn-bg text-warn'
                  }`}
                >
                  <AlertTriangle className="mt-[1px] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="tabular-nums">{v.summary[lang]}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Auto-opened compact living weather card directly above RouteConditionsStrip */}
      {onToggleAutoLiveRain && onRefreshLiveContext && (
        <LiveWeatherCard
          context={liveContext}
          loading={liveContextLoading}
          autoLiveRain={autoLiveRain}
          onToggleAutoLiveRain={onToggleAutoLiveRain}
          onRefresh={onRefreshLiveContext}
          origin={origin}
          destination={destination}
          origPreferredKota={origPreferredKota}
          destPreferredKota={destPreferredKota}
          departureHour={departureHour}
          hasCustomDepartureHour={hasCustomDepartureHour}
          weatherVotes={weatherVotes}
          onVoteWeather={onVoteWeather}
          onUndoWeatherVote={onUndoWeatherVote}
          paused={weatherPaused}
          inline
        />
      )}

      {/* Slim inline notice banner after weather vote/undo (no double toast) */}
      <AnimatePresence initial={false}>
        {weatherNotice && (
          <WeatherNoticeBanner
            notice={weatherNotice}
            onDismiss={onDismissWeatherNotice}
            onSeeOptions={onBack}
            onEnableRainDelays={onEnableRainDelays}
          />
        )}
      </AnimatePresence>

      {/* Unified A -> B Route Conditions Strip */}
      <RouteConditionsStrip
        key={pinnedKey ?? route.id}
        route={route}
        originLabel={originLabel}
        destinationLabel={destinationLabel}
        lang={lang}
      />

      {/* Operating-hour banner */}
      {(isAfterHours || hasClosedLeg) && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-[12px] border border-danger/25 bg-danger-bg px-3 py-2.5 text-[12.5px] leading-snug text-danger"
        >
          <Moon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="flex flex-col gap-0.5">
            <div className="font-semibold">{t('routeDetail.afterHoursBannerTitle')}</div>
            <p className="text-[12px] text-danger/90">
              {t('routeDetail.afterHoursBannerBody')}
            </p>
          </div>
        </div>
      )}

      {/* Conflict banner */}
      {conflictNotes.length > 0 && (
        <div
          role="status"
          className="flex flex-col gap-1 rounded-[12px] border border-warn/25 bg-warn-bg px-3 py-2.5 text-[12px] leading-snug text-warn"
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t('conditions.conflictTitle')}</span>
          </div>
          {conflictNotes.map((note, idx) => (
            <p key={idx}>
              {note[lang]}
            </p>
          ))}
        </div>
      )}

      {/* Timeline steps */}
      <section aria-labelledby="route-steps-heading" className="flex flex-col gap-2.5">
        <h3 id="route-steps-heading" className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted">
          {t('routeDetail.stepsTitle')}
        </h3>

        <ol className="flex list-none flex-col p-0">
          {route.legs.map((leg, index) => {
            const isLast = index === route.legs.length - 1;
            const isWalk = leg.mode === 'walk';
            const isMikro = leg.mode === 'mikrotrans';
            const isOjol = leg.mode === 'ojol_moto' || leg.mode === 'ojol_car';
            const isRailOrBrt = !isWalk && !isMikro && !isOjol;
            const isNightCorridor = Boolean(
              leg.lineId && LINE_BY_ID.get(leg.lineId)?.operatingHours?.is24h === true,
            );
            const copyTarget = leg.deepLink?.targetLabel || leg.fromName;
            const displayTarget = formatPlaceDisplayName(copyTarget, lang);
            const displayFromName = formatPlaceDisplayName(leg.fromName, lang);
            const displayToName = formatPlaceDisplayName(leg.toName, lang);

            const lineStyle: React.CSSProperties = isWalk
              ? { borderLeft: `3px dotted ${leg.color}` }
              : isMikro || isOjol
                ? { borderLeft: `3px dashed ${leg.color}` }
                : { borderLeft: `4px solid ${leg.color}` };

            return (
              <li key={leg.id} className="relative flex gap-3 pb-4 last:pb-1">
                {/* Timeline dot + colored track */}
                <div className="flex w-5 shrink-0 flex-col items-center">
                  <span
                    className="mt-1 h-3 w-3 shrink-0 rounded-full border-2 border-card"
                    style={{ backgroundColor: leg.color }}
                    aria-hidden="true"
                  />
                  {!isLast && (
                    <span
                      className="mt-1 w-0 flex-1"
                      style={lineStyle}
                      aria-hidden="true"
                    />
                  )}
                </div>

                {/* Step body */}
                <div className="min-w-0 flex-1 rounded-[12px] border border-line bg-card p-3">
                  {/* Top metadata row */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ModeBadge
                        mode={leg.mode}
                        lineCode={isRailOrBrt || isMikro ? leg.lineCode : undefined}
                        compact
                      />
                      {leg.closedWarning && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-danger-bg px-2 py-0.5 text-[11px] font-semibold text-danger">
                          <Moon className="h-3 w-3 shrink-0" aria-hidden="true" />
                          {t('routeDetail.closedLineBadge')}
                        </span>
                      )}
                      {isMikro && leg.isHailAnywhere && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-warn-bg px-2 py-0.5 text-[11px] font-semibold text-warn">
                          <Hand className="h-3 w-3 shrink-0" aria-hidden="true" />
                          {t('routeDetail.hailAnywhereBadge')}
                        </span>
                      )}
                    </div>

                    <div className="tabular-nums text-[12px] font-semibold text-ink">
                      {formatDurationRange(
                        leg.durationMin,
                        (min) => t('routeDetail.legDurationExact', { min }),
                        (min, max) => t('routeDetail.legDuration', { min, max }),
                      )}
                    </div>
                  </div>

                  {/* Plain-English per-step traffic, rain, GG, CFD, flood notes */}
                  {leg.dipml && (() => {
                    const info = leg.dipml;
                    const isRail =
                      (leg.mode === 'mrt' || leg.mode === 'lrt' || leg.mode === 'krl') &&
                      info.confidence === 'rail_immune';
                    const hasFlood = Boolean(info.floodSeverity && info.floodSeverity !== 'unknown');
                    const hasRain = Boolean(
                      !isWalk && route.dipml?.rainAdjusted && !isRail && info.addedMinutes > 0,
                    );
                    const chips: Array<{ key: string; label: string; tone: string; Icon?: typeof TrainFront }> = [];

                    if (isWalk) {
                      if (info.stormAlert) {
                        chips.push({
                          key: 'storm',
                          label: t('strip.details.stormAlert', { alert: info.stormAlert }),
                          tone: 'bg-danger-bg text-danger',
                          Icon: AlertTriangle,
                        });
                      }
                      if (hasFlood) {
                        chips.push({
                          key: 'flood',
                          label: t('dipml.step.floodNearby'),
                          tone: 'bg-danger-bg text-danger',
                          Icon: Waves,
                        });
                      } else if (info.legHeavyRain) {
                        chips.push({
                          key: 'heavy-rain',
                          label: t('dipml.live.heavyRainLabel'),
                          tone: 'bg-[#e6eef3] text-[#1d4058]',
                          Icon: CloudRain,
                        });
                      } else if (info.legRaining) {
                        chips.push({
                          key: 'rain',
                          label: t('dipml.live.rainLabel'),
                          tone: 'bg-[#e6eef3] text-[#1d4058]',
                          Icon: CloudRain,
                        });
                      }
                    } else if (isRail && hasAnyRoadDisruption) {
                      chips.push({
                        key: 'rail',
                        label: t('dipml.step.railClear'),
                        tone: 'bg-[#e6eef3] text-[#1d4058]',
                        Icon: TrainFront,
                      });
                    } else if (!isRail) {
                      if (info.stormAlert) {
                        chips.push({
                          key: 'storm',
                          label: t('strip.details.stormAlert', { alert: info.stormAlert }),
                          tone: 'bg-danger-bg text-danger',
                          Icon: AlertTriangle,
                        });
                      }
                      if (hasFlood) {
                        chips.push({
                          key: 'flood',
                          label:
                            info.addedMinutes > 0
                              ? t('dipml.step.floodDelay', { min: info.addedMinutes })
                              : t('dipml.step.floodNearby'),
                          tone: 'bg-danger-bg text-danger',
                          Icon: Waves,
                        });
                      } else if (hasRain) {
                        chips.push({
                          key: 'rain',
                          label: t('dipml.step.rainTrafficDelay', { min: info.addedMinutes }),
                          tone: 'bg-[#e6eef3] text-[#1d4058]',
                          Icon: CloudRain,
                        });
                      } else if (info.addedMinutes > 0) {
                        chips.push({
                          key: 'traffic',
                          label: t('dipml.step.trafficDelay', { min: info.addedMinutes }),
                          tone:
                            info.level === 'severe'
                              ? 'bg-danger-bg text-danger'
                              : info.level === 'heavy' || info.addedMinutes >= 5
                                ? 'bg-[#faeedc] text-[#8a4a04]'
                                : 'bg-paper text-muted',
                        });
                      }

                      if (info.isGanjilGenapActive) {
                        chips.push({
                          key: 'gg',
                          label: t('dipml.step.ggHours'),
                          tone: 'bg-[#faeedc] text-[#8a4a04]',
                        });
                      }
                      if (info.isCfdActive) {
                        chips.push({
                          key: 'cfd',
                          label: t('dipml.step.cfdDetour'),
                          tone: 'bg-[#faeedc] text-[#8a4a04]',
                        });
                      }
                    }

                    if (chips.length === 0) return null;
                    return (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {chips.map(({ key, label, tone, Icon }) => (
                          <span
                            key={key}
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold leading-tight tabular-nums ${tone}`}
                          >
                            {Icon && <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />}
                            <span>{label}</span>
                          </span>
                        ))}
                      </div>
                    );
                  })()}

                  {/* Leg instruction */}
                  <div className="mt-2 flex flex-col gap-1">
                    {isWalk ? (
                      <>
                        <p className="text-[13.5px] font-semibold text-ink">
                          {leg.distanceMeters < 1000
                            ? t('routeDetail.walkStep', {
                                distance: Math.round(leg.distanceMeters),
                                min: Math.max(1, Math.round((leg.durationMin[0] + leg.durationMin[1]) / 2)),
                              })
                            : t('routeDetail.walkStepKm', {
                                distance: (leg.distanceMeters / 1000).toFixed(1),
                                min: Math.max(1, Math.round((leg.durationMin[0] + leg.durationMin[1]) / 2)),
                              })}
                        </p>
                        <p className="text-[12px] text-muted">
                          {displayFromName} → {displayToName}
                        </p>
                      </>
                    ) : isOjol ? (
                      <>
                        <p className="text-[13.5px] font-semibold text-ink">
                          {t('routeDetail.ojolStep', {
                            service: leg.mode === 'ojol_moto' ? 'GoRide / GrabBike' : 'GoCar / GrabCar',
                            target: displayTarget,
                          })}
                        </p>
                        <p className="text-[12px] text-muted tabular-nums">
                          {formatDistanceShort(leg.distanceMeters)} ·{' '}
                          <span className="font-mono-code font-semibold text-ink">
                            {formatFareRange(leg.fareIdr, t('routeDetail.fareFree'))}
                          </span>
                        </p>
                        <p className="text-[11.5px] leading-snug text-muted">
                          {t('routeDetail.ojolEstimateNote')}
                        </p>

                        {/* Gojek / Grab handoff + Copy stop name */}
                        {leg.deepLink && (
                          <div className="mt-1 flex flex-col gap-2 pt-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                data-ride-app="gojek"
                                data-ride-url={isSafeRideDeepLink(leg.deepLink.gojek) ? leg.deepLink.gojek : undefined}
                                onClick={() => void handleOpenRideApp(leg, 'Gojek', leg.deepLink!.gojek)}
                                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[9px] bg-[#007B0E] px-3 text-[12px] font-bold text-white shadow-[0_1px_2px_rgba(0,0,0,0.12)] transition-colors hover:bg-[#00650B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink active:scale-[0.98] lg:min-h-[34px]"
                              >
                                <GojekMark />
                                <span>{t('routeDetail.openInGojek')}</span>
                              </button>

                              <button
                                type="button"
                                data-ride-app="grab"
                                data-ride-url={isSafeRideDeepLink(leg.deepLink.grab) ? leg.deepLink.grab : undefined}
                                onClick={() => void handleOpenRideApp(leg, 'Grab', leg.deepLink!.grab)}
                                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[9px] bg-[#007E33] px-3 text-[12px] font-bold text-white shadow-[0_1px_2px_rgba(0,0,0,0.12)] transition-colors hover:bg-[#00692A] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink active:scale-[0.98] lg:min-h-[34px]"
                              >
                                <GrabMark />
                                <span>{t('routeDetail.openInGrab')}</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => void handleCopyStop(leg, copyTarget)}
                                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[9px] border border-line bg-paper px-3 text-[12px] font-semibold text-ink transition-colors hover:bg-surface active:scale-[0.98] lg:min-h-[34px]"
                              >
                                {copiedLegId === leg.id ? (
                                  <>
                                    <Check className="h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />
                                    <span className="text-ok">{t('routeDetail.copiedStopName')}</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
                                    <span>{t('routeDetail.copyStopName')}</span>
                                  </>
                                )}
                              </button>

                              <span className="hidden items-center rounded-full border border-line bg-paper px-2 py-0.5 text-[11px] font-medium text-muted lg:inline-flex">
                                {t('routeDetail.mobileAppBadge')}
                              </span>
                            </div>

                            {handoffFeedback?.legId === leg.id && (
                              <div
                                role="status"
                                aria-live="polite"
                                data-ride-handoff-feedback={handoffFeedback.app.toLowerCase()}
                                className="inline-flex w-fit items-center gap-1.5 rounded-[8px] border border-ok/25 bg-ok-bg px-2.5 py-1.5 text-[11.5px] font-semibold leading-snug text-ok"
                              >
                                <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                <span>{handoffFeedback.message}</span>
                              </div>
                            )}

                            {handoffLegId === leg.id && (
                              <p className="m-0 text-[11.5px] leading-snug text-muted">
                                {t('routeDetail.deepLinkFailNote')}
                              </p>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        {leg.lineName && (
                          <p className="m-0 text-[13.5px] font-bold text-ink">
                            {leg.lineName}
                          </p>
                        )}
                        <p className="m-0 text-[12.5px] font-medium text-ink">
                          {t('routeDetail.boardAt', { stop: displayFromName })}
                        </p>
                        <p className="m-0 text-[12.5px] text-muted">
                          {t('routeDetail.exitAt', { stop: displayToName })}
                          {leg.stopCount && leg.stopCount > 0 ? (
                            <span className="tabular-nums">
                              {' '}
                              · {t('routeDetail.rideStops', { count: leg.stopCount })}
                            </span>
                          ) : null}
                        </p>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-[11.5px] text-muted">
                          {leg.waitMin && (
                            <span className="inline-flex items-center gap-1 tabular-nums">
                              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                              {t('routeDetail.waitRange', {
                                min: leg.waitMin[0],
                                max: leg.waitMin[1],
                              })}
                            </span>
                          )}
                          <span className="font-mono-code font-semibold text-ink">
                            {formatFareRange(leg.fareIdr, t('routeDetail.fareFree'))}
                          </span>
                        </div>

                        {/* Mikrotrans hail-along-loop & direction guidance */}
                        {isMikro && (
                          <div className="mt-1 flex flex-col gap-1.5 rounded-[10px] border border-warn/25 bg-warn-bg px-2.5 py-2 text-[11.5px] leading-snug text-warn">
                            {leg.directionHint && (
                              <div className="flex items-start gap-1.5 font-semibold text-ink">
                                <Compass className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" aria-hidden="true" />
                                <span>
                                  {t('routeDetail.oneWayDirectionLabel')}: {leg.directionHint[lang]}
                                </span>
                              </div>
                            )}
                            <p>{t('routeDetail.hailAlongLoopNote')}</p>
                            {leg.lowConfidenceWait && (
                              <p className="font-medium text-warn">
                                {t('routeDetail.lowConfidenceWaitNote')}
                              </p>
                            )}
                          </div>
                        )}

                        {!isMikro && leg.directionHint && (
                          <p className="m-0 pt-0.5 text-[11.5px] text-muted">
                            {leg.directionHint[lang]}
                          </p>
                        )}

                        {isNightCorridor && (
                          <p className="m-0 pt-0.5 text-[11.5px] font-medium text-ok">
                            {t('routeDetail.nightServiceNote')}
                          </p>
                        )}

                        {/* Quick copy boarding stop name */}
                        <div className="pt-1.5">
                          <button
                            type="button"
                            onClick={() => void handleCopyStop(leg, leg.fromName)}
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[8px] border border-line bg-paper px-3 text-[12px] font-semibold text-muted transition-colors hover:bg-surface hover:text-ink lg:min-h-[30px] lg:px-2.5 lg:text-[11.5px]"
                          >
                            {copiedLegId === leg.id ? (
                              <>
                                <Check className="h-3 w-3 shrink-0 text-ok" aria-hidden="true" />
                                <span className="text-ok">{t('routeDetail.copiedStopName')}</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span>{t('routeDetail.copyStopName')}</span>
                              </>
                            )}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {/* Report a mistake right inside the detail view */}
      <div className="rounded-[12px] border border-line bg-paper p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="m-0 text-[12.5px] font-semibold text-ink">
              {t('routeDetail.reportMistake')}
            </p>
            <p className="m-0 text-[11.5px] text-muted">
              {t('routeDetail.reportHint')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenReport(route)}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[10px] border border-line-strong bg-card px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-surface active:scale-[0.98] lg:min-h-[36px]"
          >
            <Flag className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
            <span>{t('routeDetail.reportMistake')}</span>
          </button>
        </div>
      </div>

      {/* Honest estimate disclaimer */}
      <p className="px-1 text-[11px] leading-snug text-muted">
        {t('dipml.detail.compactNote')}
      </p>
    </motion.div>
  );
}
