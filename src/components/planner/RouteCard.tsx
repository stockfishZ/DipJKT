import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  CloudRain,
  Footprints,
  Moon,
  Repeat2,
  TrainFront,
  Waves,
} from 'lucide-react';
import { formatDistanceShort, formatIdrShort } from '../../engine/geo';
import type { Lang, RouteOption } from '../../types';
import { RouteModeSequence } from './ModeBadge';

export interface RouteCardProps {
  route: RouteOption;
  lang: Lang;
  selected?: boolean;
  /** Brief static highlight when a route moved up or became #1 after a weather update. */
  highlighted?: boolean;
  onSelect: (route: RouteOption) => void;
}

export const RouteCard = memo(function RouteCard({
  route,
  lang,
  selected = false,
  highlighted = false,
  onSelect,
}: RouteCardProps) {
  const { t } = useTranslation();

  const [minDur, maxDur] = route.totalDurationMin;
  const durationText =
    minDur === maxDur ? `${minDur}` : `${minDur}–${maxDur}`;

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

  const hasClosedLeg = route.legs.some((leg) => leg.closedWarning);
  const isBestMatch = route.tier === 'best_match' && route.violations.length === 0;
  const hasHardViolation = route.violations.some((v) => v.severity === 'hard');
  const firstViolation = route.violations[0];
  const extraViolations = Math.max(0, route.violations.length - 1);
  const dipml = route.dipml;
  const showRailSkipsJam = Boolean(
    dipml &&
      dipml.railImmune &&
      (dipml.overallLevel === 'heavy' || dipml.overallLevel === 'severe'),
  );
  const trafficLevelLabel = dipml
    ? showRailSkipsJam
      ? t('dipml.levels.railSkips')
      : dipml.addedMinutes > 0 && dipml.overallLevel !== 'clear'
        ? t('dipml.levels.withAdded', {
            level: t(`dipml.levels.${dipml.overallLevel}`),
            min: dipml.addedMinutes,
          })
        : t(`dipml.levels.${dipml.overallLevel}`)
    : null;
  const trafficTone = !dipml
    ? ''
    : showRailSkipsJam
      ? 'bg-[#e6eef3] text-[#1d4058]'
      : dipml.overallLevel === 'severe'
        ? 'bg-danger-bg text-danger'
        : dipml.overallLevel === 'heavy'
          ? 'bg-[#faeedc] text-[#92400e]'
          : dipml.overallLevel === 'moderate'
            ? 'bg-warn-bg text-warn'
            : 'bg-ok-bg text-ok';
  const showConfidenceShort = Boolean(
    dipml && !showRailSkipsJam && dipml.sourceLabel !== 'rail_immune',
  );
  const hasFlood = Boolean(dipml?.floodSeverity && dipml.floodSeverity !== 'unknown');

  return (
    <motion.button
      type="button"
      onClick={() => onSelect(route)}
      aria-pressed={selected}
      whileHover={{ y: -2 }}
      whileTap={{ y: 0, scale: 0.985 }}
      transition={{ duration: 0.15, ease: [0.2, 0.8, 0.2, 1] }}
      className={`group w-full rounded-[12px] border p-3.5 text-left transition-[color,background-color,border-color,box-shadow] duration-700 ${
        selected
          ? 'border-accent bg-[#f0f4f7] ring-1 ring-accent/25'
          : highlighted
            ? 'border-accent/45 bg-[#f2f6f9] ring-1 ring-accent/45'
            : 'border-line bg-card hover:border-line-strong'
      }`}
    >
      {/* Row 1: Hero Time & Price (Plus Jakarta Sans tabular-nums) */}
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="font-num text-[24px] font-extrabold leading-none tracking-[-0.03em] text-ink">
            {durationText}
          </span>
          <span className="text-[13px] font-semibold text-muted">
            {t('routeCard.minUnit')}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <span className="font-num text-[16px] font-bold leading-none tracking-[-0.02em] text-ink">
            {fareText}
          </span>
          <ChevronRight
            className="h-4 w-4 shrink-0 text-muted/70 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-ink"
            aria-hidden="true"
          />
        </div>
      </div>

      {/* Row 2: Mode sequence badges */}
      <div className="mt-2.5">
        <RouteModeSequence legs={route.legs} compact />
      </div>

      {/* Row 3: Walk, transfers, tags */}
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] font-medium text-muted">
        <span className="inline-flex items-center gap-1 tabular-nums">
          <Footprints className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{walkText || formatDistanceShort(route.totalWalkMeters)}</span>
        </span>

        <span className="inline-flex items-center gap-1 tabular-nums">
          <Repeat2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{transferText}</span>
        </span>

        {hasClosedLeg && (
          <span className="inline-flex items-center gap-1 rounded-full bg-danger-bg px-2 py-0.5 text-[11px] font-semibold text-danger">
            <Moon className="h-3 w-3 shrink-0" aria-hidden="true" />
            {t('routeCard.afterHoursBadge')}
          </span>
        )}
      </div>

      {/* Row 3b: Compact DipML traffic & live context row */}
      {dipml && trafficLevelLabel && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] font-semibold">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 leading-tight tabular-nums ${trafficTone}`}
          >
            {showRailSkipsJam && (
              <TrainFront className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>{trafficLevelLabel}</span>
          </span>

          {dipml.ganjilGenapAffected && (
            <span className="inline-flex items-center rounded-full bg-[#faeedc] px-2 py-0.5 leading-tight text-[#8a4a04]">
              {t('dipml.badges.ggHours')}
            </span>
          )}

          {dipml.cfdAffected && (
            <span className="inline-flex items-center rounded-full bg-[#faeedc] px-2 py-0.5 leading-tight text-[#8a4a04]">
              {t('dipml.badges.cfd')}
            </span>
          )}

          {hasFlood && (
            <span className="inline-flex items-center gap-1 rounded-full bg-danger-bg px-2 py-0.5 leading-tight text-danger">
              <Waves className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t('dipml.badges.floodNearby')}</span>
            </span>
          )}

          {dipml.rainAdjusted && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[#e6eef3] px-2 py-0.5 leading-tight text-[#1d4058]">
              <CloudRain className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>
                {dipml.rainSource === 'user_vote'
                  ? t('dipml.badges.userRain')
                  : dipml.rainSource === 'community_quorum'
                    ? t('dipml.badges.communityRain')
                    : dipml.liveWeatherUsed
                      ? t('dipml.badges.liveRain')
                      : t('dipml.badges.rainAdj')}
              </span>
            </span>
          )}

          {showConfidenceShort && (
            <span className="ml-auto text-[10.5px] font-medium text-muted">
              {t(`dipml.confidence.${dipml.sourceLabel}_short`)}
            </span>
          )}
        </div>
      )}

      {/* Row 4: Tags + Match / Broken-rule badge */}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-line pt-2.5">
        {route.tags.slice(0, 2).map((tag) => (
          <span
            key={tag}
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold leading-tight ${
              tag === 'fastest'
                ? 'bg-accent/12 text-accent'
                : 'bg-surface text-ink/85'
            }`}
          >
            {t(`tags.${tag}`)}
          </span>
        ))}

        {isBestMatch ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-ok-bg px-2 py-0.5 text-[11px] font-semibold leading-tight text-ok">
            <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('rules.fitsAll')}</span>
          </span>
        ) : (
          firstViolation && (
            <span
              className={`inline-flex max-w-full items-start gap-1 rounded-[8px] px-2 py-0.5 text-[11px] font-semibold leading-snug ${
                hasHardViolation
                  ? 'bg-danger-bg text-danger'
                  : 'bg-warn-bg text-warn'
              }`}
            >
              <AlertTriangle className="mt-[1px] h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="tabular-nums">
                {firstViolation.summary[lang]}
                {extraViolations > 0 ? ` (+${extraViolations})` : ''}
              </span>
            </span>
          )
        )}
      </div>
    </motion.button>
  );
});
