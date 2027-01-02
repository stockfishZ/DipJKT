import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatPlaceDisplayName } from '../../data/places';
import type { Lang, RouteLeg, RouteOption } from '../../types';

export interface RouteConditionsStripProps {
  route: RouteOption;
  originLabel: string;
  destinationLabel: string;
  lang?: Lang;
}

type BadgeIconKind =
  | 'rain'
  | 'mist'
  | 'storm'
  | 'flood'
  | 'traffic'
  | 'gg'
  | 'rail'
  | 'cfd'
  | 'sun'
  | 'cloud';

type BadgeTone = 'ok' | 'rain' | 'storm' | 'mist' | 'warn' | 'cfd' | 'danger' | 'rail';

interface ToneStyle {
  bg: string;
  fg: string;
  border: string;
  icon: string;
  dot: string;
}

const TONE_STYLE: Record<BadgeTone, ToneStyle> = {
  ok: { bg: '#e4f2ea', fg: '#145c3b', border: '#0f766e', icon: '#0f766e', dot: '#10b981' },
  rain: { bg: '#e0f2fe', fg: '#075985', border: '#0284c7', icon: '#0284c7', dot: '#0284c7' },
  storm: { bg: '#0c4a6e', fg: '#fcfbf9', border: '#0c4a6e', icon: '#e0f2fe', dot: '#38bdf8' },
  mist: { bg: '#e2e8f0', fg: '#334155', border: '#64748b', icon: '#475569', dot: '#64748b' },
  warn: { bg: '#faeedc', fg: '#8a4a04', border: '#b45309', icon: '#b45309', dot: '#b45309' },
  cfd: { bg: '#faeedc', fg: '#8a4a04', border: '#b45309', icon: '#b45309', dot: '#b45309' },
  danger: { bg: '#f9e6e5', fg: '#9f2222', border: '#b93a32', icon: '#b93a32', dot: '#b93a32' },
  rail: { bg: '#1d2530', fg: '#fcfbf9', border: '#1d2530', icon: '#fcfbf9', dot: '#34d399' },
};

/**
 * Crisp 24x24 solid-cutout glyphs echoing ModeBadge.tsx's right-facing side-profile style
 * so floating condition pills & mobile circular bubbles feel razor-sharp and cohesive.
 */
function StripIcon({ kind, color, size = 14 }: { kind: BadgeIconKind; color: string; size?: number }) {
  switch (kind) {
    case 'rail':
      // Sleek bullet-nose MRT side-profile silhouette matching ModeBadge.tsx
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M1.5 7.2h10.8c2.6 0 4.9 1 6.7 2.8l2.5 2.6c1 1 1 2.6-.1 3.6a3.4 3.4 0 0 1-2.4.9H1.5V7.2Zm2.3 2.5a.8.8 0 0 0-.8.8v2.2a.8.8 0 0 0 .8.8h3.9a.8.8 0 0 0 .8-.8v-2.2a.8.8 0 0 0-.8-.8H3.8Zm6.3 0a.8.8 0 0 0-.8.8v2.2a.8.8 0 0 0 .8.8h5.7a.8.8 0 0 0 .7-1.2l-1.6-2.2a.9.9 0 0 0-.7-.4h-4.1Z"
          />
          <rect x="1.5" y="18.6" width="21" height="1.7" rx="0.85" />
        </svg>
      );
    case 'traffic':
      // Solid right-facing side-profile car silhouette echoing ModeBadge.tsx
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M4.2 10.6 6.7 6.8A2.8 2.8 0 0 1 9 5.6h5.1c1 0 2 .5 2.6 1.3l2.1 2.9 1.8.6a2.3 2.3 0 0 1 1.6 2.2v2.9a1.4 1.4 0 0 1-1.4 1.4h-.8a3 3 0 0 0-5.6 0H9.6a3 3 0 0 0-5.6 0h-.8a1.4 1.4 0 0 1-1.4-1.4v-2.8a2.5 2.5 0 0 1 2.4-2.1Zm3.6-3.3a.9.9 0 0 0-.7.4l-1.4 2.1H11V7.3H7.8Zm4.8 0v2.5h4.3l-1.6-2.1a.9.9 0 0 0-.7-.4h-2Z"
          />
          <circle cx="6.8" cy="16.9" r="2.3" />
          <circle cx="17.2" cy="16.9" r="2.3" />
        </svg>
      );
    case 'cfd':
      // Solid right-facing walking figure echoing ModeBadge.tsx
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <circle cx="13.2" cy="4.4" r="2.2" />
          <path d="M12.2 7.5c-1.1 0-2 .6-2.5 1.6L7.4 13a1.1 1.1 0 1 0 1.9 1.1l1.4-2.3-.5 3.1-3.3 5a1.25 1.25 0 1 0 2.1 1.4l2.9-4.4 1.6 1.5 1 3a1.25 1.25 0 1 0 2.4-.8l-1.2-3.6c-.1-.3-.3-.6-.6-.9l-1.6-1.5.5-2.6 1.1 1.2c.3.3.7.5 1.2.5h1.5a1.1 1.1 0 1 0 0-2.2h-1l-1.9-2.2a3.1 3.1 0 0 0-2.4-1.3Z" />
        </svg>
      );
    case 'rain':
      // Filled modern cloud + crisp tilted raindrop capsules
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <path d="M7.2 14.8h10.2a4.1 4.1 0 0 0 .5-8.17A5.6 5.6 0 0 0 7.1 5.6a4.6 4.6 0 0 0 .1 9.2Z" />
          <path
            d="M8.8 16.9 7.8 20.1M13 16.9l-1 3.2M17.2 16.9l-1 3.2"
            stroke={color}
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'storm':
      // Filled storm cloud + sharp warm amber lightning bolt
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <path d="M6.8 13.8h10.7a3.9 3.9 0 0 0 .5-7.77 5.5 5.5 0 0 0-10.6-1 4.4 4.4 0 0 0-.6 8.77Z" />
          <path
            d="M12.9 12.2 8.9 17.6h3.2l-1.3 4.8 4.9-5.8h-3.3l.5-4.4Z"
            fill="#fbbf24"
          />
        </svg>
      );
    case 'flood':
      // Clean solid water wave bands + crisp droplet crest
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3.2s-3.3 3.8-3.3 6.1a3.3 3.3 0 0 0 6.6 0C15.3 7 12 3.2 12 3.2Z"
            fill={color}
          />
          <path
            d="M3 15.6c2.1 0 2.1-1.9 4.5-1.9s2.4 1.9 4.5 1.9 2.4-1.9 4.5-1.9 2.4 1.9 4.5 1.9"
            stroke={color}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M3 19.8c2.1 0 2.1-1.9 4.5-1.9s2.4 1.9 4.5 1.9 2.4-1.9 4.5-1.9 2.4 1.9 4.5 1.9"
            stroke={color}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'mist':
      // Balanced rounded haze pill bars
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <rect x="4" y="6.2" width="12.5" height="2.4" rx="1.2" />
          <rect x="2.5" y="11" width="19" height="2.4" rx="1.2" />
          <rect x="6" y="15.8" width="13.5" height="2.4" rx="1.2" />
        </svg>
      );
    case 'gg':
      // Balanced crisp no-entry Odd-Even emblem
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} aria-hidden="true">
          <circle cx="12" cy="12" r="8.4" strokeWidth="2.2" />
          <path d="M6.4 6.4 17.6 17.6" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case 'sun':
      // Crisp filled solar disc + short rounded rays
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <circle cx="12" cy="12" r="4.6" />
          <path
            d="M12 2.8v2.1M12 19.1v2.1M2.8 12h2.1M19.1 12h2.1M5.5 5.5 7 7M17 17l1.5 1.5M5.5 18.5 7 17M17 7l1.5-1.5"
            stroke={color}
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      );
    default:
      // Filled smooth cumulus cloud silhouette
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
          <path d="M6.8 18.2h10.8a4.2 4.2 0 0 0 .5-8.37 5.7 5.7 0 0 0-10.9-1.05A4.7 4.7 0 0 0 6.8 18.2Z" />
        </svg>
      );
  }
}

interface StretchInfo {
  leg: RouteLeg;
  segKind: 'ok' | 'rain' | 'storm' | 'mist' | 'warn' | 'cfd' | 'danger' | 'rail';
  icon: BadgeIconKind;
  tone: BadgeTone;
  shortLabel: string;
  priority: number;
  isNotable: boolean;
  detailText: string;
  titleLabel: string;
}

interface NodeInfo {
  label: string;
  shortLabel: string;
  dotColor: string;
  isFlood: boolean;
  detailText: string;
}

function shortStopName(raw: string, lang: string): string {
  const display = formatPlaceDisplayName(raw, lang);
  const cleaned = display
    .replace(/^(?:(?:Stasiun|Halte|Across|Seberang|Sbr\.?)\s+)+/i, '')
    .trim();
  if (cleaned.length <= 10) return cleaned;
  const firstWord = cleaned.split(/\s+/)[0];
  return firstWord.length <= 10 ? firstWord : `${firstWord.slice(0, 9)}…`;
}

function isMistCondition(cond: string | undefined): boolean {
  if (!cond) return false;
  const l = cond.toLowerCase();
  return l.includes('mist') || l.includes('haze') || l.includes('fog') || l.includes('kabur') || l.includes('kabut');
}

export function RouteConditionsStrip({
  route,
  originLabel,
  destinationLabel,
  lang,
}: RouteConditionsStripProps) {
  const { t, i18n } = useTranslation();
  const effectiveLang = lang ?? i18n.resolvedLanguage ?? i18n.language ?? 'en';

  const model = useMemo(() => {
    const displayOrigin = formatPlaceDisplayName(originLabel, effectiveLang);
    const displayDestination = formatPlaceDisplayName(destinationLabel, effectiveLang);

    const rawTransit = route.legs.filter(
      (leg) => leg.mode !== 'walk' || leg.distanceMeters >= 450,
    );
    const legsToShow = (rawTransit.length > 0 ? rawTransit : route.legs).slice(0, 4);

    const hasAnyRoadDisruption = route.legs.some((leg) => {
      const info = leg.dipml;
      if (!info) return false;
      const isRailLeg =
        (leg.mode === 'mrt' || leg.mode === 'lrt' || leg.mode === 'krl') &&
        info.confidence === 'rail_immune';
      if (isRailLeg) return false;
      const isWalkLeg = leg.mode === 'walk';
      return (
        (!isWalkLeg &&
          (info.addedMinutes >= 2 || info.isCfdActive || info.isGanjilGenapActive)) ||
        info.legRaining ||
        info.legHeavyRain ||
        Boolean(info.floodSeverity && info.floodSeverity !== 'unknown') ||
        Boolean(info.stormAlert)
      );
    });

    const stretches: StretchInfo[] = legsToShow.map((leg) => {
      const info = leg.dipml;
      const isWalk = leg.mode === 'walk';
      const isRail =
        (leg.mode === 'mrt' || leg.mode === 'lrt' || leg.mode === 'krl') &&
        info?.confidence === 'rail_immune';
      const hasFlood = Boolean(info?.floodSeverity && info.floodSeverity !== 'unknown');
      const hasStorm = Boolean(info?.stormAlert);
      const hasCfd = !isWalk && Boolean(info?.isCfdActive);
      const hasGg = !isWalk && Boolean(info?.isGanjilGenapActive);
      const isHeavyRain = Boolean(info?.legHeavyRain);
      const isRaining = Boolean(info?.legRaining);
      const isMist = !isRaining && !isHeavyRain && isMistCondition(info?.weatherCondition);
      const addedMin = info?.addedMinutes ?? 0;
      const regionPart = info?.regionLabel ? `${info.regionLabel}` : '';
      const modeName =
        leg.lineCode ||
        (leg.mode === 'walk'
          ? t('modes.walk')
          : leg.mode === 'ojol_moto'
            ? t('modes.ojolMotoShort')
            : leg.mode === 'ojol_car'
              ? t('modes.ojolCarShort')
              : t(`modes.${leg.mode}`));

      if (hasFlood) {
        return {
          leg,
          segKind: 'danger',
          icon: 'flood',
          tone: 'danger',
          shortLabel: t('strip.badges.flood'),
          priority: 5,
          isNotable: true,
          titleLabel: modeName,
          detailText:
            addedMin > 0
              ? t('dipml.step.floodDelay', { min: addedMin })
              : t('dipml.step.floodNearby'),
        };
      }

      if (hasStorm) {
        return {
          leg,
          segKind: 'storm',
          icon: 'storm',
          tone: 'storm',
          shortLabel: t('strip.badges.storm'),
          priority: 5,
          isNotable: true,
          titleLabel: modeName,
          detailText: t('strip.details.stormAlert', { alert: info!.stormAlert }),
        };
      }

      if (isWalk) {
        if (isHeavyRain) {
          return {
            leg,
            segKind: 'storm',
            icon: 'storm',
            tone: 'storm',
            shortLabel: t('strip.badges.heavyRain'),
            priority: 3,
            isNotable: true,
            titleLabel: modeName,
            detailText: regionPart
              ? `${regionPart} · ${t('dipml.live.heavyRainLabel')}`
              : t('dipml.live.heavyRainLabel'),
          };
        }

        if (isRaining) {
          return {
            leg,
            segKind: 'rain',
            icon: 'rain',
            tone: 'rain',
            shortLabel: t('strip.badges.rain'),
            priority: 2,
            isNotable: true,
            titleLabel: modeName,
            detailText: regionPart
              ? `${regionPart} · ${info?.weatherCondition || t('dipml.live.rainLabel')}`
              : info?.weatherCondition || t('dipml.live.rainLabel'),
          };
        }

        if (isMist) {
          return {
            leg,
            segKind: 'mist',
            icon: 'mist',
            tone: 'mist',
            shortLabel: t('strip.badges.mist'),
            priority: 1,
            isNotable: true,
            titleLabel: modeName,
            detailText: regionPart
              ? `${regionPart} · ${info?.weatherCondition || t('strip.badges.mist')}`
              : t('strip.badges.mist'),
          };
        }

        return {
          leg,
          segKind: 'ok',
          icon: 'sun',
          tone: 'ok',
          shortLabel: t('strip.badges.clear'),
          priority: 0,
          isNotable: false,
          titleLabel: modeName,
          detailText: regionPart
            ? `${regionPart} · ${t('strip.details.walkClear')}`
            : t('strip.details.walkClear'),
        };
      }

      if (hasCfd) {
        return {
          leg,
          segKind: 'cfd',
          icon: 'cfd',
          tone: 'cfd',
          shortLabel: t('strip.badges.cfd'),
          priority: 4,
          isNotable: true,
          titleLabel: modeName,
          detailText: t('strip.details.cfd'),
        };
      }

      if (isRail) {
        if (hasAnyRoadDisruption) {
          return {
            leg,
            segKind: 'rail',
            icon: 'rail',
            tone: 'rail',
            shortLabel: '',
            priority: 2,
            isNotable: true,
            titleLabel: modeName,
            detailText: regionPart
              ? `${regionPart} · ${t('strip.details.railSkips')}`
              : t('strip.details.railSkips'),
          };
        }
        return {
          leg,
          segKind: 'ok',
          icon: isMist ? 'mist' : 'sun',
          tone: isMist ? 'mist' : 'ok',
          shortLabel: isMist ? t('strip.badges.mist') : t('strip.badges.clear'),
          priority: isMist ? 1 : 0,
          isNotable: isMist,
          titleLabel: modeName,
          detailText: regionPart
            ? `${regionPart} · ${t('strip.details.clear')}`
            : t('strip.details.clear'),
        };
      }

      if (addedMin >= 5 || info?.level === 'heavy' || info?.level === 'severe') {
        const rainText = isRaining || isHeavyRain || route.dipml?.rainAdjusted;
        return {
          leg,
          segKind: isHeavyRain ? 'storm' : isRaining ? 'rain' : 'warn',
          icon: isHeavyRain ? 'storm' : isRaining ? 'rain' : 'traffic',
          tone: 'warn',
          shortLabel: t('strip.badges.delay', { min: addedMin }),
          priority: 4,
          isNotable: true,
          titleLabel: modeName,
          detailText: rainText
            ? t('dipml.step.rainTrafficDelay', { min: addedMin })
            : t('dipml.step.trafficDelay', { min: addedMin }),
        };
      }

      if (hasGg) {
        return {
          leg,
          segKind: 'warn',
          icon: 'gg',
          tone: 'mist',
          shortLabel: t('strip.badges.gg'),
          priority: 3,
          isNotable: true,
          titleLabel: modeName,
          detailText: t('dipml.step.ggHours'),
        };
      }

      if (isHeavyRain) {
        return {
          leg,
          segKind: 'storm',
          icon: 'storm',
          tone: 'storm',
          shortLabel: t('strip.badges.heavyRain'),
          priority: 3,
          isNotable: true,
          titleLabel: modeName,
          detailText: regionPart
            ? `${regionPart} · ${t('dipml.live.heavyRainLabel')}`
            : t('dipml.live.heavyRainLabel'),
        };
      }

      if (isRaining) {
        return {
          leg,
          segKind: 'rain',
          icon: 'rain',
          tone: 'rain',
          shortLabel: t('strip.badges.rain'),
          priority: 2,
          isNotable: true,
          titleLabel: modeName,
          detailText: regionPart
            ? `${regionPart} · ${info?.weatherCondition || t('dipml.live.rainLabel')}`
            : info?.weatherCondition || t('dipml.live.rainLabel'),
        };
      }

      if (addedMin >= 2) {
        return {
          leg,
          segKind: 'warn',
          icon: 'traffic',
          tone: 'warn',
          shortLabel: t('strip.badges.delay', { min: addedMin }),
          priority: 2,
          isNotable: true,
          titleLabel: modeName,
          detailText: t('dipml.step.trafficDelay', { min: addedMin }),
        };
      }

      if (isMist) {
        return {
          leg,
          segKind: 'mist',
          icon: 'mist',
          tone: 'mist',
          shortLabel: t('strip.badges.mist'),
          priority: 1,
          isNotable: true,
          titleLabel: modeName,
          detailText: regionPart
            ? `${regionPart} · ${info?.weatherCondition || t('strip.badges.mist')}`
            : t('strip.badges.mist'),
        };
      }

      return {
        leg,
        segKind: 'ok',
        icon: 'sun',
        tone: 'ok',
        shortLabel: t('strip.badges.clear'),
        priority: 0,
        isNotable: false,
        titleLabel: modeName,
        detailText: regionPart
          ? `${regionPart} · ${t('strip.details.clear')}`
          : t('strip.details.clear'),
      };
    });

    const isAllCalm = stretches.every((s) => !s.isNotable);

    // Build stop nodes (length = stretches.length + 1)
    const nodes: NodeInfo[] = [];
    for (let i = 0; i <= stretches.length; i++) {
      if (i === 0) {
        const s = stretches[0];
        nodes.push({
          label: displayOrigin,
          shortLabel: shortStopName(originLabel, effectiveLang),
          dotColor: TONE_STYLE[s.tone].dot,
          isFlood: s.tone === 'danger',
          detailText: s.detailText,
        });
      } else if (i === stretches.length) {
        const s = stretches[stretches.length - 1];
        nodes.push({
          label: displayDestination,
          shortLabel: shortStopName(destinationLabel, effectiveLang),
          dotColor: TONE_STYLE[s.tone].dot,
          isFlood: s.tone === 'danger',
          detailText: s.detailText,
        });
      } else {
        const prev = stretches[i - 1];
        const next = stretches[i];
        const rawStopName = next.leg.fromName || prev.leg.toName;
        const stopName = formatPlaceDisplayName(rawStopName, effectiveLang);
        const pick = next.priority >= prev.priority ? next : prev;
        nodes.push({
          label: stopName,
          shortLabel: shortStopName(rawStopName, effectiveLang),
          dotColor: TONE_STYLE[pick.tone].dot,
          isFlood: pick.tone === 'danger',
          detailText: pick.detailText,
        });
      }
    }

    // Header summary pill (Weather split pill removed per user request)
    let statusBadge: { label: string; tone: BadgeTone } | null = null;
    if (stretches.some((s) => s.tone === 'danger')) {
      statusBadge = { label: t('strip.status.floodNearby'), tone: 'danger' };
    } else if (stretches.some((s) => s.tone === 'storm')) {
      statusBadge = { label: t('strip.status.stormAlert'), tone: 'storm' };
    } else if (stretches.some((s) => s.tone === 'cfd')) {
      statusBadge = { label: t('strip.status.cfd'), tone: 'cfd' };
    } else if (stretches.some((s) => s.tone === 'warn')) {
      statusBadge = { label: t('strip.status.traffic'), tone: 'warn' };
    } else if (stretches.some((s) => s.tone === 'rain')) {
      statusBadge = { label: t('strip.status.rain'), tone: 'rain' };
    } else if (stretches.some((s) => s.tone === 'mist')) {
      statusBadge = { label: t('strip.status.hazy'), tone: 'mist' };
    } else if (isAllCalm) {
      statusBadge = { label: t('strip.status.clearDry'), tone: 'ok' };
    }

    // Default active index: highest-priority stretch
    let bestIdx = 0;
    let bestPrio = -1;
    stretches.forEach((s, i) => {
      if (s.priority > bestPrio) {
        bestPrio = s.priority;
        bestIdx = i;
      }
    });

    return { stretches, nodes, isAllCalm, statusBadge, defaultIdx: bestIdx };
  }, [route, originLabel, destinationLabel, effectiveLang, t]);

  const [selectedKind, setSelectedKind] = useState<{ kind: 'stretch' | 'node'; idx: number }>(() => ({
    kind: 'stretch',
    idx: model.defaultIdx,
  }));

  const safeStretchIdx =
    selectedKind.kind === 'stretch' && selectedKind.idx < model.stretches.length
      ? selectedKind.idx
      : model.defaultIdx;

  const count = model.stretches.length;
  const badgeTrackRef = useRef<HTMLDivElement | null>(null);
  const badgeBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [liftedFlags, setLiftedFlags] = useState<boolean[]>([]);

  const measureCollisions = useCallback(() => {
    if (model.isAllCalm || count < 2) {
      setLiftedFlags((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const track = badgeTrackRef.current;
    if (!track) return;
    const trackWidth = track.getBoundingClientRect().width;
    if (trackWidth <= 0) return;

    const minGapPx = 8;
    const nextFlags: boolean[] = new Array(count).fill(false);
    let lastGroundRight = -Infinity;
    let lastLiftedRight = -Infinity;

    for (let i = 0; i < count; i++) {
      const btn = badgeBtnRefs.current[i];
      const pillEl = btn?.firstElementChild as HTMLElement | null;
      const pillWidth = pillEl ? pillEl.getBoundingClientRect().width : 28;
      const pct = ((i + 0.5) / count) * 100;
      const clampedPct = Math.min(86, Math.max(14, pct));
      const cx = (clampedPct / 100) * trackWidth;
      const left = cx - pillWidth / 2;
      const right = cx + pillWidth / 2;

      if (left < lastGroundRight + minGapPx && left >= lastLiftedRight + minGapPx) {
        nextFlags[i] = true;
        lastLiftedRight = right;
      } else if (left < lastGroundRight + minGapPx && lastLiftedRight < lastGroundRight) {
        nextFlags[i] = true;
        lastLiftedRight = right;
      } else {
        nextFlags[i] = false;
        lastGroundRight = right;
      }
    }

    setLiftedFlags((prev) => {
      if (prev.length === nextFlags.length && prev.every((v, idx) => v === nextFlags[idx])) {
        return prev;
      }
      return nextFlags;
    });
  }, [model.isAllCalm, count]);

  useLayoutEffect(() => {
    measureCollisions();
  }, [measureCollisions, model.stretches]);

  useEffect(() => {
    const track = badgeTrackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureCollisions());
    observer.observe(track);
    return () => observer.disconnect();
  }, [measureCollisions]);

  const needsLift = !model.isAllCalm && liftedFlags.some(Boolean);
  const statusStyle = model.statusBadge ? TONE_STYLE[model.statusBadge.tone] : null;

  const segBgClass = (kind: StretchInfo['segKind']) => {
    switch (kind) {
      case 'rain':
        return 'rc-rain-anim';
      case 'storm':
        return 'rc-storm-anim';
      case 'cfd':
        return 'rc-cfd-anim';
      case 'mist':
        return 'bg-[#64748b]';
      case 'warn':
        return 'bg-[#b45309]';
      case 'danger':
        return 'bg-[#b93a32]';
      case 'rail':
        return 'bg-[#1d2530]';
      default:
        return 'bg-[#0f766e]';
    }
  };

  return (
    <section
      aria-labelledby="route-conditions-heading"
      className="@container flex flex-col gap-1.5 rounded-[14px] border border-line bg-paper px-3 py-2.5"
    >
      <style>{`
        @keyframes rcRainFlow { from { background-position: 0 0; } to { background-position: 24px 0; } }
        .rc-rain-anim {
          background-image: repeating-linear-gradient(-55deg, #0284c7 0px, #0284c7 5px, #38bdf8 5px, #38bdf8 9px);
          background-size: 24px 24px;
          animation: rcRainFlow 1.5s linear infinite;
        }
        .rc-storm-anim {
          background-image: repeating-linear-gradient(-55deg, #0c4a6e 0px, #0c4a6e 5px, #0369a1 5px, #0369a1 10px);
          background-size: 24px 24px;
          animation: rcRainFlow 1s linear infinite;
        }
        .rc-cfd-anim {
          background-image: repeating-linear-gradient(90deg, #b45309 0px, #b45309 7px, #f59e0b 7px, #f59e0b 12px);
        }
        @keyframes rcFloodPulse {
          0%, 100% { box-shadow: 0 0 0 0 rgba(185, 58, 50, 0.55); }
          50% { box-shadow: 0 0 0 6px rgba(185, 58, 50, 0); }
        }
        .rc-flood-pulse { animation: rcFloodPulse 2s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) {
          .rc-rain-anim, .rc-storm-anim, .rc-flood-pulse { animation: none !important; }
        }
      `}</style>

      {/* Header row */}
      <div className="flex items-center justify-between gap-2">
        <h3
          id="route-conditions-heading"
          className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted"
        >
          {t('strip.title')}
        </h3>
        {model.statusBadge && statusStyle && (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-bold leading-none whitespace-nowrap"
            style={{
              backgroundColor: statusStyle.bg,
              color: statusStyle.fg,
              borderColor: statusStyle.border,
            }}
          >
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: statusStyle.dot }}
              aria-hidden="true"
            />
            <span>{model.statusBadge.label}</span>
          </span>
        )}
      </div>

      {/* Floating badge tier + stems (uniform height unless adjacent badges genuinely collide) */}
      <div className="flex flex-col">
        <div
          ref={badgeTrackRef}
          className={`relative mx-3 ${needsLift ? 'h-[68px]' : 'h-[36px]'}`}
        >
          {model.isAllCalm ? (
            <button
              type="button"
              onClick={() => setSelectedKind({ kind: 'stretch', idx: 0 })}
              className="absolute bottom-0 left-1/2 flex -translate-x-1/2 flex-col items-center cursor-pointer before:absolute before:-inset-2.5 before:content-[''] lg:before:hidden"
              aria-label={t('strip.status.clearDry')}
            >
              <span
                className="inline-flex h-[26px] items-center gap-1 rounded-full border px-2.5 text-[11.5px] font-bold leading-none whitespace-nowrap shadow-[0_1px_5px_rgba(15,23,42,0.14)]"
                style={{
                  backgroundColor: TONE_STYLE.ok.bg,
                  color: TONE_STYLE.ok.fg,
                  borderColor: TONE_STYLE.ok.border,
                }}
              >
                <StripIcon kind="sun" color={TONE_STYLE.ok.icon} size={14} />
                <span>{t('strip.status.clearDry')}</span>
              </span>
              <span
                aria-hidden="true"
                className="block h-[9px] w-[1.5px]"
                style={{ backgroundColor: TONE_STYLE.ok.border, opacity: 0.6 }}
              />
            </button>
          ) : (
            model.stretches.map((s, i) => {
              const style = TONE_STYLE[s.tone];
              const pct = ((i + 0.5) / count) * 100;
              // Clamp outer badge anchors slightly inward so labels never clip card edges
              const clampedPct = count === 1 ? 50 : Math.min(86, Math.max(14, pct));
              // Stay on one level baseline unless collision detection bumped this badge higher
              const lift = Boolean(liftedFlags[i]);
              const stemPx = lift ? 40 : 9;
              const isSelected = selectedKind.kind === 'stretch' && safeStretchIdx === i;

              return (
                <button
                  key={`${s.leg.id}-badge`}
                  ref={(el) => {
                    badgeBtnRefs.current[i] = el;
                  }}
                  type="button"
                  onClick={() => setSelectedKind({ kind: 'stretch', idx: i })}
                  aria-pressed={isSelected}
                  aria-label={`${s.titleLabel}: ${s.detailText}`}
                  className={`absolute bottom-0 flex -translate-x-1/2 flex-col items-center cursor-pointer before:absolute before:-inset-x-2.5 before:-inset-y-2 before:content-[''] lg:before:hidden ${
                    lift ? 'z-20' : 'z-10'
                  }`}
                  style={{ left: `${clampedPct}%` }}
                >
                  <span
                    className={`inline-flex h-[26px] items-center justify-center rounded-full border text-[11px] font-bold leading-none whitespace-nowrap shadow-[0_1px_5px_rgba(15,23,42,0.14)] ${
                      s.shortLabel
                        ? 'min-w-[26px] gap-0 px-1 @[350px]:gap-1 @[350px]:px-2'
                        : 'w-[26px]'
                    } ${s.tone === 'danger' ? 'rc-flood-pulse' : ''} ${
                      isSelected ? 'ring-2 ring-offset-1 ring-accent/50' : ''
                    }`}
                    style={{
                      backgroundColor: style.bg,
                      color: style.fg,
                      borderColor: style.border,
                    }}
                  >
                    <span className="inline-flex shrink-0">
                      <StripIcon kind={s.icon} color={style.icon} size={14} />
                    </span>
                    {s.shortLabel && (
                      <span className="hidden @[350px]:inline font-num">{s.shortLabel}</span>
                    )}
                  </span>
                  <span
                    aria-hidden="true"
                    className="block w-[1.5px]"
                    style={{
                      height: `${stemPx}px`,
                      backgroundColor: style.border,
                      opacity: 0.65,
                    }}
                  />
                </button>
              );
            })
          )}
        </div>

        {/* Colored route bar + interactive stop dots */}
        <div className="relative mx-3 -mt-[2px] h-5">
          {model.stretches.map((s, i) => (
            <button
              key={`${s.leg.id}-seg`}
              type="button"
              onClick={() => setSelectedKind({ kind: 'stretch', idx: i })}
              aria-label={`${s.titleLabel}: ${s.detailText}`}
              className={`absolute top-1/2 h-[6px] -translate-y-1/2 rounded-full cursor-pointer ${segBgClass(s.segKind)}`}
              style={{
                left: `${(i / count) * 100}%`,
                width: `${(1 / count) * 100}%`,
              }}
            />
          ))}

          {model.nodes.map((node, i) => {
            const pct = (i / Math.max(1, model.nodes.length - 1)) * 100;
            const isSelected = selectedKind.kind === 'node' && selectedKind.idx === i;
            return (
              <button
                key={`node-${i}`}
                type="button"
                aria-pressed={isSelected}
                aria-label={`${node.label}: ${node.detailText}`}
                onClick={() => setSelectedKind({ kind: 'node', idx: i })}
                className="absolute top-1/2 z-10 flex h-11 w-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full cursor-pointer lg:h-6 lg:w-6"
                style={{ left: `${pct}%` }}
              >
                <span
                  className={`flex items-center justify-center rounded-full border-2 border-white shadow-sm ${
                    node.isFlood
                      ? 'rc-flood-pulse h-4 w-4 bg-[#b93a32]'
                      : isSelected
                        ? 'h-4 w-4 scale-105'
                        : 'h-3 w-3'
                  }`}
                  style={{ backgroundColor: node.isFlood ? '#b93a32' : node.dotColor }}
                >
                  {node.isFlood ? (
                    <span className="text-[9px] font-black leading-none text-white">!</span>
                  ) : isSelected ? (
                    <span className="h-1 w-1 rounded-full bg-white" />
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>

        {/* Minimal endpoint labels (A / B) */}
        <div className="relative mx-1 mt-0.5 h-5 text-[11px]">
          {model.nodes.map((node, i) => {
            const isFirst = i === 0;
            const isLast = i === model.nodes.length - 1;
            const isSel = selectedKind.kind === 'node' && selectedKind.idx === i;
            if (!isFirst && !isLast && !isSel) return null;
            const pct = (i / Math.max(1, model.nodes.length - 1)) * 100;
            const posStyle: React.CSSProperties = isFirst
              ? { left: 0 }
              : isLast
                ? { right: 0 }
                : { left: `${pct}%`, transform: 'translateX(-50%)' };
            return (
              <button
                key={`lbl-${i}`}
                type="button"
                onClick={() => setSelectedKind({ kind: 'node', idx: i })}
                className={`absolute top-0 max-w-[44%] truncate whitespace-nowrap leading-snug before:absolute before:-inset-y-3 before:inset-x-0 before:content-[''] lg:before:hidden ${
                  isSel ? 'font-bold text-ink' : 'font-medium text-muted'
                }`}
                style={posStyle}
              >
                {isFirst ? `A·${node.shortLabel}` : isLast ? `B·${node.shortLabel}` : node.shortLabel}
              </button>
            );
          })}
        </div>
      </div>

      {/* Visible scannable descriptions for every stretch (zero tap required!) */}
      {model.isAllCalm ? (
        <p className="flex min-w-0 items-center gap-1.5 border-t border-line pt-1.5 text-[11.5px] leading-snug text-ink">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: TONE_STYLE.ok.dot }}
            aria-hidden="true"
          />
          <span className="min-w-0 truncate">{t('strip.details.clear')}</span>
        </p>
      ) : (
        <ul className="flex list-none flex-col gap-1 border-t border-line p-0 pt-1.5">
          {model.stretches.map((s, i) => {
            const stStyle = TONE_STYLE[s.tone];
            const isHighlighted =
              (selectedKind.kind === 'stretch' && safeStretchIdx === i) ||
              (selectedKind.kind === 'node' &&
                (selectedKind.idx === i || selectedKind.idx === i + 1));
            return (
              <li key={`${s.leg.id}-desc`}>
                <button
                  type="button"
                  onClick={() => setSelectedKind({ kind: 'stretch', idx: i })}
                  className={`flex w-full min-w-0 items-start gap-2 rounded-[8px] px-1.5 py-1 text-left text-[11.5px] leading-snug transition-colors ${
                    isHighlighted ? 'bg-card/90 text-ink' : 'text-ink/85 hover:bg-card/60'
                  }`}
                >
                  <span
                    className="mt-[5px] h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: stStyle.dot }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 break-words">
                    <strong className="font-bold text-ink">{s.titleLabel}</strong>{' '}
                    <span className="text-muted">·</span>{' '}
                    <span>{s.detailText}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
