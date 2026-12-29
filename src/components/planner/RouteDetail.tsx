import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  CloudRain,
  Compass,
  Copy,
  ExternalLink,
  Flag,
  Footprints,
  Hand,
  Moon,
  Repeat2,
  TrainFront,
  Waves,
} from 'lucide-react';
import { formatDistanceShort, formatIdrShort } from '../../engine/geo';
import type { Lang, LocalizedText, RouteLeg, RouteOption } from '../../types';
import { ModeBadge } from './ModeBadge';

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
}: RouteDetailProps) {
  const { t } = useTranslation();
  const [copiedLegId, setCopiedLegId] = useState<string | null>(null);
  const [handoffLegId, setHandoffLegId] = useState<string | null>(null);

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
  const dipml = route.dipml;
  const transitDipmlLegs = route.legs.filter((leg) => leg.mode !== 'walk' && leg.dipml);
  const departureSlotLabel = dipml
    ? t('dipml.time.slotLabelWib', {
        day: t(`dipml.days.${dipml.dayOfWeek}`),
        hour: String(Math.floor(dipml.departureHour)).padStart(2, '0'),
      })
    : null;
  const dipmlLevelTone = !dipml
    ? ''
    : dipml.overallLevel === 'severe'
      ? 'bg-danger-bg text-danger'
      : dipml.overallLevel === 'heavy'
        ? 'bg-[#faeedc] text-[#92400e]'
        : dipml.overallLevel === 'moderate'
          ? 'bg-warn-bg text-warn'
          : 'bg-ok-bg text-ok';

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

  const handleOpenRideApp = async (leg: RouteLeg, url: string) => {
    if (leg.deepLink?.targetLabel) {
      await copyTextSafe(leg.deepLink.targetLabel);
    }
    setHandoffLegId(leg.id);
    window.open(url, '_blank', 'noopener,noreferrer');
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
              {originLabel} → {destinationLabel}
            </p>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="tabular-nums text-[24px] font-bold leading-none tracking-[-0.025em] text-ink">
                {durationText}
              </span>
              <span className="text-[13px] font-medium text-muted">
                {t('routeCard.minUnit')}
              </span>
            </div>
          </div>

          <div className="shrink-0 text-right">
            <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
              {t('routeCard.fareRange')}
            </div>
            <div className="mt-0.5 tabular-nums font-mono-code text-[15px] font-bold text-ink">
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

      {/* DipML traffic, conditions & confidence breakdown */}
      {dipml && departureSlotLabel && (
        <section
          aria-labelledby="dipml-detail-heading"
          className="flex flex-col gap-2.5 rounded-[14px] border border-line bg-paper p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id="dipml-detail-heading"
              className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted"
            >
              {t('dipml.detail.title')}
            </h3>
            <span className="tabular-nums font-mono-code text-[11.5px] font-semibold text-ink">
              {departureSlotLabel}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-semibold">
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 leading-tight ${dipmlLevelTone}`}
            >
              <span>{t(`dipml.levels.${dipml.overallLevel}`)}</span>
            </span>

            <span className="tabular-nums text-[12px] font-semibold text-ink">
              {dipml.addedMinutes > 0
                ? t('dipml.detail.addedMinutes', { min: dipml.addedMinutes })
                : t('dipml.detail.noAddedMinutes')}
            </span>

            <span className="ml-auto rounded-full border border-line bg-card px-2 py-0.5 text-[11px] font-semibold text-muted">
              {t(`dipml.confidence.${dipml.sourceLabel}`)}
            </span>
          </div>

          {(dipml.railImmune ||
            dipml.ganjilGenapAffected ||
            dipml.cfdAffected ||
            dipml.rainAdjusted ||
            (dipml.floodSeverity && dipml.floodSeverity !== 'unknown')) && (
            <ul className="flex list-none flex-col gap-1.5 p-0 text-[12px] leading-snug">
              {dipml.railImmune && (
                <li className="flex items-start gap-2 rounded-[9px] bg-[#e6eef3] px-2.5 py-1.5 font-medium text-[#1d4058]">
                  <TrainFront className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('dipml.detail.railImmuneShort')}</span>
                </li>
              )}
              {dipml.ganjilGenapAffected && (
                <li className="flex items-start gap-2 rounded-[9px] bg-[#faeedc] px-2.5 py-1.5 font-medium text-[#8a4a04]">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('dipml.detail.ggNote')}</span>
                </li>
              )}
              {dipml.cfdAffected && (
                <li className="flex items-start gap-2 rounded-[9px] bg-[#faeedc] px-2.5 py-1.5 font-medium text-[#8a4a04]">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('dipml.detail.cfdNote')}</span>
                </li>
              )}
              {dipml.rainAdjusted && (
                <li className="flex items-start gap-2 rounded-[9px] bg-[#e6eef3] px-2.5 py-1.5 font-medium text-[#1d4058]">
                  <CloudRain className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {dipml.liveWeatherUsed
                      ? t('dipml.detail.rainNoteLive')
                      : t('dipml.detail.rainNoteManual')}
                  </span>
                </li>
              )}
              {dipml.floodSeverity && dipml.floodSeverity !== 'unknown' && (
                <li className="flex items-start gap-2 rounded-[9px] bg-danger-bg px-2.5 py-1.5 font-medium text-danger">
                  <Waves className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {t('dipml.detail.floodNote', {
                      severity: t(`dipml.severity.${dipml.floodSeverity}`),
                    })}
                  </span>
                </li>
              )}
            </ul>
          )}

          {transitDipmlLegs.length > 0 && (
            <div className="flex flex-col gap-1.5 border-t border-line pt-2">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                {t('dipml.detail.perLegTitle')}
              </span>
              <ul className="flex list-none flex-col gap-1 p-0 text-[11.5px]">
                {transitDipmlLegs.map((leg) => {
                  const info = leg.dipml!;
                  const isRail = info.confidence === 'rail_immune';
                  const legLabel =
                    leg.lineCode ||
                    (leg.mode === 'ojol_moto'
                      ? t('modes.ojolMotoShort')
                      : leg.mode === 'ojol_car'
                        ? t('modes.ojolCarShort')
                        : t(`modes.${leg.mode}`));
                  return (
                    <li
                      key={`dipml-${leg.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] bg-card px-2.5 py-1.5 border border-line"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: leg.color }}
                          aria-hidden="true"
                        />
                        <span className="truncate font-semibold text-ink">{legLabel}</span>
                        <span className="text-muted">
                          · {t(`dipml.confidence.${info.confidence}`)}
                        </span>
                        {!isRail && info.coveragePct > 0 && (
                          <span className="tabular-nums text-[10.5px] text-muted">
                            ({t('dipml.detail.legCoverage', { pct: Math.round(info.coveragePct) })})
                          </span>
                        )}
                      </div>
                      <span className="tabular-nums font-mono-code font-semibold text-ink">
                        {isRail
                          ? t('dipml.levels.clear')
                          : info.addedMinutes > 0
                            ? `+${info.addedMinutes} ${t('common.minutesShort')}`
                            : t('dipml.levels.clear')}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <p className="border-t border-line pt-2 text-[11px] leading-snug text-muted">
            {t('dipml.detail.footer')}
          </p>
        </section>
      )}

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
            const isNightCorridor = leg.lineId === 'tj-1' || leg.lineId === 'tj-9';
            const copyTarget = leg.deepLink?.targetLabel || leg.fromName;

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
                          {leg.fromName} → {leg.toName}
                        </p>
                      </>
                    ) : isOjol ? (
                      <>
                        <p className="text-[13.5px] font-semibold text-ink">
                          {t('routeDetail.ojolStep', {
                            service: leg.mode === 'ojol_moto' ? 'GoRide / GrabBike' : 'GoCar / GrabCar',
                            target: copyTarget,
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
                            <div className="flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleOpenRideApp(leg, leg.deepLink!.gojek)}
                                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[9px] bg-[#15803d] px-3 text-[12px] font-semibold text-white transition-colors hover:bg-[#116932] active:scale-[0.98] lg:min-h-[34px]"
                              >
                                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                <span>{t('routeDetail.openInGojek')}</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => void handleOpenRideApp(leg, leg.deepLink!.grab)}
                                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[9px] bg-[#0f766e] px-3 text-[12px] font-semibold text-white transition-colors hover:bg-[#0c5e58] active:scale-[0.98] lg:min-h-[34px]"
                              >
                                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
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
                            </div>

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
                          {t('routeDetail.boardAt', { stop: leg.fromName })}
                        </p>
                        <p className="m-0 text-[12.5px] text-muted">
                          {t('routeDetail.exitAt', { stop: leg.toName })}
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
      <p className="px-1 text-[11.5px] leading-snug text-muted">
        {t('routeDetail.estimateCaption')}
      </p>
    </motion.div>
  );
}
