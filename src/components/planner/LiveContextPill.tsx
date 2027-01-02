import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Check,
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
import {
  KECAMATAN_BY_ID,
  kotaToRegionId,
  nearestKecamatan,
  resolveDkiKecamatanName,
} from '../../data/kecamatan';
import {
  filterDkiAlerts,
  nearestJakartaRegionId,
  pickRegionSlot,
} from '../../lib/liveContext';
import type {
  JakartaRegionId,
  KecamatanWeatherConsensus,
  LiveContext,
  LocalWeatherVote,
  LocalWeatherVoteMap,
  RegionWeather,
  ReportedWeatherCondition,
  RouteEndpoint,
  WeatherAlert,
} from '../../types';
import {
  WeatherAtmosphere,
  resolveJakartaHour,
  resolveWeatherMood,
  type WeatherMood,
} from './WeatherAtmosphere';

export interface WeatherVotePayload {
  kecamatanId: string;
  kecamatanName: string;
  kota: JakartaRegionId;
  accurate: boolean;
  condition: ReportedWeatherCondition;
  predictedCondition: string | null;
}

const WEATHER_VOTE_OPTIONS: readonly ReportedWeatherCondition[] = [
  'dry',
  'light_rain',
  'heavy_rain',
  'thunderstorm',
];

export interface LiveContextPillProps {
  context: LiveContext | null;
  loading: boolean;
  autoLiveRain: boolean;
  onToggleAutoLiveRain: (next: boolean) => void;
  onRefresh: () => void;
  origin?: RouteEndpoint | null;
  destination?: RouteEndpoint | null;
  origPreferredKota?: JakartaRegionId;
  destPreferredKota?: JakartaRegionId;
  /** Explicit custom departure hour (0..23.99 WIB), or null when live Now. */
  departureHour?: number | null;
  hasCustomDepartureHour?: boolean;
  weatherVotes?: LocalWeatherVoteMap;
  onVoteWeather?: (payload: WeatherVotePayload) => void;
  onUndoWeatherVote?: (kecamatanId: string) => void;
  compact?: boolean;
}

export interface LiveWeatherCardProps {
  context: LiveContext | null;
  loading: boolean;
  autoLiveRain: boolean;
  onToggleAutoLiveRain: (next: boolean) => void;
  onRefresh: () => void;
  origin?: RouteEndpoint | null;
  destination?: RouteEndpoint | null;
  origPreferredKota?: JakartaRegionId;
  destPreferredKota?: JakartaRegionId;
  departureHour?: number | null;
  hasCustomDepartureHour?: boolean;
  weatherVotes?: LocalWeatherVoteMap;
  onVoteWeather?: (payload: WeatherVotePayload) => void;
  onUndoWeatherVote?: (kecamatanId: string) => void;
  /** Notify parent popover when the inline 4-choice picker expands or collapses. */
  onPickerToggle?: (expanded: boolean) => void;
  /** Compact inline mode embeds full-width inside RouteDetail (no close X button). */
  inline?: boolean;
  /** Pause the atmospheric canvas animation (e.g., when mobile sheet is collapsed). */
  paused?: boolean;
  onClose?: () => void;
}

interface DisplayWeather {
  available: boolean;
  areaName: string;
  kotaLabel?: string;
  kota?: JakartaRegionId;
  kecamatanId?: string;
  kecamatanName?: string;
  condition: string;
  weatherCode: number | null;
  tempC: number | null;
  humidityPct: number | null;
  isRaining: boolean;
  isHeavyRain: boolean;
  observedAt: string | null;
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

function toDisplayFromRegion(
  region: RegionWeather,
  fallbackKotaLabel?: string,
  fallbackKecName?: string,
): DisplayWeather {
  const kecName = region.kecamatanName || fallbackKecName;
  return {
    available: true,
    areaName: kecName || region.areaName,
    kotaLabel: kecName ? fallbackKotaLabel : undefined,
    kota: region.kota,
    kecamatanId: region.kecamatanId,
    kecamatanName: kecName,
    condition: region.condition,
    weatherCode: region.weatherCode,
    tempC: region.tempC,
    humidityPct: region.humidityPct,
    isRaining: region.isRaining,
    isHeavyRain: region.isHeavyRain,
    observedAt: region.observedAt,
  };
}

function alertsMatchingDisplay(
  rawAlerts: WeatherAlert[] | undefined,
  shown: DisplayWeather | null,
  isRouteView: boolean,
): WeatherAlert[] {
  const dkiAlerts = filterDkiAlerts(rawAlerts ?? []);
  if (dkiAlerts.length === 0 || !isRouteView || !shown) return dkiAlerts;
  const shownKec = shown.kecamatanName ? resolveDkiKecamatanName(shown.kecamatanName) : null;
  const shownKota = shown.kota;
  return dkiAlerts.filter((alert) => {
    if (shownKec && alert.kecamatan.some((k) => resolveDkiKecamatanName(k) === shownKec)) {
      return true;
    }
    if (shownKota && Array.isArray(alert.affectedKota) && alert.affectedKota.includes(shownKota)) {
      return true;
    }
    return false;
  });
}

function rainShortWord(w: DisplayWeather, isId: boolean): string {
  if (w.isHeavyRain) return isId ? 'Lebat' : 'Heavy Rain';
  if (w.isRaining) return isId ? 'Hujan' : 'Rain';
  return isId ? 'Kering' : 'Dry';
}

function isFutureIso(iso: string | null | undefined, nowMs = Date.now()): boolean {
  if (!iso) return false;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > nowMs;
}

function getActiveVote(
  votes: LocalWeatherVoteMap | undefined,
  kecamatanId: string,
  isCustomHour: boolean,
): LocalWeatherVote | null {
  if (isCustomHour || !votes) return null;
  const vote = votes[kecamatanId];
  if (!vote || !isFutureIso(vote.expiresAt)) return null;
  return vote;
}

function getActiveCommunityConsensus(
  communityWeather: Record<string, KecamatanWeatherConsensus> | undefined,
  kecamatanId: string,
  isCustomHour: boolean,
): KecamatanWeatherConsensus | null {
  if (isCustomHour || !communityWeather) return null;
  const consensus = communityWeather[kecamatanId];
  if (
    !consensus ||
    consensus.totalVotes <= 0 ||
    !consensus.leadingCondition ||
    !isFutureIso(consensus.expiresAt)
  ) {
    return null;
  }
  return consensus;
}

function overlayConditionFields(condition: ReportedWeatherCondition): {
  condition: string;
  weatherCode: number;
  isRaining: boolean;
  isHeavyRain: boolean;
} {
  switch (condition) {
    case 'dry':
      return { condition: 'Clear', weatherCode: 0, isRaining: false, isHeavyRain: false };
    case 'light_rain':
      return { condition: 'Light Rain', weatherCode: 61, isRaining: true, isHeavyRain: false };
    case 'heavy_rain':
      return { condition: 'Heavy Rain', weatherCode: 63, isRaining: true, isHeavyRain: true };
    case 'thunderstorm':
      return { condition: 'Thunderstorm', weatherCode: 95, isRaining: true, isHeavyRain: true };
  }
}

function inferPredictedCondition(w: DisplayWeather): ReportedWeatherCondition {
  const code = w.weatherCode ?? -1;
  const text = w.condition.toLowerCase();
  if (
    code === 95 ||
    code === 96 ||
    code === 97 ||
    code === 99 ||
    text.includes('thunder') ||
    text.includes('petir') ||
    text.includes('badai') ||
    text.includes('storm')
  ) {
    return 'thunderstorm';
  }
  if (
    w.isHeavyRain ||
    code === 63 ||
    code === 65 ||
    code === 67 ||
    code === 82 ||
    text.includes('heavy rain') ||
    text.includes('hujan lebat') ||
    text.includes('deras')
  ) {
    return 'heavy_rain';
  }
  if (
    w.isRaining ||
    [51, 53, 55, 56, 57, 60, 61, 62, 66, 80, 81].includes(code) ||
    text.includes('rain') ||
    text.includes('shower') ||
    text.includes('drizzle') ||
    text.includes('hujan') ||
    text.includes('gerimis')
  ) {
    return 'light_rain';
  }
  return 'dry';
}

function applyOverlayToDisplay(
  base: DisplayWeather | null,
  override: ReportedWeatherCondition | null,
  fallbackTarget: { id: string; name: string; kota: JakartaRegionId },
): DisplayWeather | null {
  if (!override) return base;
  const overlay = overlayConditionFields(override);
  if (base) {
    return {
      ...base,
      condition: overlay.condition,
      weatherCode: overlay.weatherCode,
      isRaining: overlay.isRaining,
      isHeavyRain: overlay.isHeavyRain,
    };
  }
  return {
    available: true,
    areaName: fallbackTarget.name,
    kota: fallbackTarget.kota,
    kecamatanId: fallbackTarget.id,
    kecamatanName: fallbackTarget.name,
    condition: overlay.condition,
    weatherCode: overlay.weatherCode,
    tempC: null,
    humidityPct: null,
    isRaining: overlay.isRaining,
    isHeavyRain: overlay.isHeavyRain,
    observedAt: null,
  };
}

function resolveDisplayTargetKec(
  context: LiveContext | null,
  origin: RouteEndpoint | null | undefined,
  destination: RouteEndpoint | null | undefined,
  side: 'start' | 'end',
  hasRegionsPair: boolean,
  origPreferredKota?: JakartaRegionId,
  destPreferredKota?: JakartaRegionId,
): { id: string; name: string; kota: JakartaRegionId; kotaLabel?: string } {
  if (hasRegionsPair && origin && destination) {
    const picked =
      side === 'end'
        ? nearestKecamatan(destination.coord[1], destination.coord[0], destPreferredKota)
        : nearestKecamatan(origin.coord[1], origin.coord[0], origPreferredKota);
    return {
      id: picked.id,
      name: picked.name,
      kota: kotaToRegionId(picked.kota) ?? 'pusat',
      kotaLabel: picked.kotaLabel,
    };
  }
  if (origin) {
    const picked = nearestKecamatan(origin.coord[1], origin.coord[0], origPreferredKota);
    return {
      id: picked.id,
      name: picked.name,
      kota: kotaToRegionId(picked.kota) ?? 'pusat',
      kotaLabel: picked.kotaLabel,
    };
  }
  if (destination) {
    const picked = nearestKecamatan(destination.coord[1], destination.coord[0], destPreferredKota);
    return {
      id: picked.id,
      name: picked.name,
      kota: kotaToRegionId(picked.kota) ?? 'pusat',
      kotaLabel: picked.kotaLabel,
    };
  }
  const kemayoran = KECAMATAN_BY_ID.get('jakpus-kemayoran');
  return {
    id: 'jakpus-kemayoran',
    name: context?.weather?.areaName || kemayoran?.name || 'Kemayoran',
    kota: 'pusat',
    kotaLabel: kemayoran?.kotaLabel,
  };
}

function useLiveWeatherEndpoints(
  context: LiveContext | null,
  origin: RouteEndpoint | null | undefined,
  destination: RouteEndpoint | null | undefined,
  departureHour: number | null | undefined,
  origPreferredKota?: JakartaRegionId,
  destPreferredKota?: JakartaRegionId,
) {
  const hasBothEndpoints = Boolean(origin && destination);
  const regions = context?.regions;
  const kecamatanWeather = context?.kecamatanWeather;

  return useMemo(() => {
    const defaultWeather: DisplayWeather | null = context?.weather?.available
      ? {
          available: true,
          areaName: context.weather.areaName,
          condition: context.weather.condition,
          weatherCode: context.weather.weatherCode,
          tempC: context.weather.tempC,
          humidityPct: context.weather.humidityPct,
          isRaining: context.weather.isRaining,
          isHeavyRain: context.weather.isHeavyRain,
          observedAt: context.weather.observedAt,
        }
      : null;

    if (hasBothEndpoints && origin && destination && (regions || kecamatanWeather)) {
      const startKec = nearestKecamatan(origin.coord[1], origin.coord[0], origPreferredKota);
      const endKec = nearestKecamatan(destination.coord[1], destination.coord[0], destPreferredKota);
      const sKotaId: JakartaRegionId =
        kotaToRegionId(startKec.kota) ??
        nearestJakartaRegionId(origin.coord[1], origin.coord[0], regions);
      const eKotaId: JakartaRegionId =
        kotaToRegionId(endKec.kota) ??
        nearestJakartaRegionId(destination.coord[1], destination.coord[0], regions);

      const rawStartKec = kecamatanWeather?.[startKec.id];
      const rawEndKec = kecamatanWeather?.[endKec.id];
      const rawStart = rawStartKec ?? regions?.[sKotaId];
      const rawEnd = rawEndKec ?? regions?.[eKotaId];

      if (rawStart && rawEnd) {
        const pickedStart =
          departureHour !== null && departureHour !== undefined
            ? pickRegionSlot(rawStart, departureHour)
            : rawStart;
        const pickedEnd =
          departureHour !== null && departureHour !== undefined
            ? pickRegionSlot(rawEnd, departureHour)
            : rawEnd;
        const sEntry = rawStartKec ? KECAMATAN_BY_ID.get(startKec.id) : undefined;
        const eEntry = rawEndKec ? KECAMATAN_BY_ID.get(endKec.id) : undefined;
        const sd = toDisplayFromRegion(pickedStart, sEntry?.kotaLabel, sEntry?.name);
        const ed = toDisplayFromRegion(pickedEnd, eEntry?.kotaLabel, eEntry?.name);
        if (!sd.kota) sd.kota = sKotaId;
        if (!ed.kota) ed.kota = eKotaId;
        if (!sd.kecamatanId) sd.kecamatanId = startKec.id;
        if (!ed.kecamatanId) ed.kecamatanId = endKec.id;
        if (!sd.kecamatanName) sd.kecamatanName = startKec.name;
        if (!ed.kecamatanName) ed.kecamatanName = endKec.name;
        const split =
          sd.isRaining !== ed.isRaining || sd.isHeavyRain !== ed.isHeavyRain;
        return {
          startDisplay: sd,
          endDisplay: ed,
          startKecId: startKec.id,
          endKecId: endKec.id,
          hasRegionsPair: true,
          isWeatherSplit: split,
        };
      }
    }

    return {
      startDisplay: defaultWeather,
      endDisplay: defaultWeather,
      startKecId: origin
        ? nearestKecamatan(origin.coord[1], origin.coord[0], origPreferredKota).id
        : destination
          ? nearestKecamatan(destination.coord[1], destination.coord[0], destPreferredKota).id
          : 'jakpus-kemayoran',
      endKecId: destination
        ? nearestKecamatan(destination.coord[1], destination.coord[0], destPreferredKota).id
        : origin
          ? nearestKecamatan(origin.coord[1], origin.coord[0], origPreferredKota).id
          : 'jakpus-kemayoran',
      hasRegionsPair: false,
      isWeatherSplit: false,
    };
  }, [
    context,
    hasBothEndpoints,
    origin,
    destination,
    regions,
    kecamatanWeather,
    departureHour,
    origPreferredKota,
    destPreferredKota,
  ]);
}

/**
 * Living Option A atmospheric weather card (dual-canvas cross-fade, Start | End switcher,
 * icon-only refresh, flood/storm alert strip, and Auto rain boost switch).
 * Used both as a popover from LiveContextPill and embedded inline inside RouteDetail.
 */
export function LiveWeatherCard({
  context,
  loading,
  autoLiveRain,
  onToggleAutoLiveRain,
  onRefresh,
  origin = null,
  destination = null,
  origPreferredKota,
  destPreferredKota,
  departureHour = null,
  hasCustomDepartureHour,
  weatherVotes,
  onVoteWeather,
  onUndoWeatherVote,
  onPickerToggle,
  inline = false,
  paused = false,
  onClose,
}: LiveWeatherCardProps) {
  const { t, i18n } = useTranslation();
  const isId = i18n.language === 'id';
  const [activeSide, setActiveSide] = useState<'start' | 'end'>('start');
  const [pickerExpanded, setPickerExpanded] = useState(false);
  const [frontSlot, setFrontSlot] = useState<'a' | 'b'>('a');
  const [slotMoods, setSlotMoods] = useState<{ a: WeatherMood; b: WeatherMood }>({
    a: 'offline',
    b: 'offline',
  });
  const frontSlotRef = useRef<'a' | 'b'>('a');
  const currentMoodRef = useRef<WeatherMood | null>(null);
  const changeButtonRef = useRef<HTMLButtonElement | null>(null);

  const isCustomHour =
    hasCustomDepartureHour ?? (departureHour !== null && departureHour !== undefined);

  const { startDisplay, endDisplay, hasRegionsPair } = useLiveWeatherEndpoints(
    context,
    origin,
    destination,
    departureHour,
    origPreferredKota,
    destPreferredKota,
  );

  useEffect(() => {
    setActiveSide('start');
    setPickerExpanded(false);
  }, [origin?.coord?.[0], origin?.coord?.[1], destination?.coord?.[0], destination?.coord?.[1]]);

  const rawShownWeather = hasRegionsPair
    ? activeSide === 'end'
      ? endDisplay
      : startDisplay
    : startDisplay;

  const targetKec = useMemo(
    () =>
      resolveDisplayTargetKec(
        context,
        origin,
        destination,
        activeSide,
        hasRegionsPair,
        origPreferredKota,
        destPreferredKota,
      ),
    [context, origin, destination, activeSide, hasRegionsPair, origPreferredKota, destPreferredKota],
  );

  const targetAreaLabel = hasRegionsPair
    ? rawShownWeather?.kecamatanName ||
      targetKec.name ||
      rawShownWeather?.areaName ||
      t('dipml.live.defaultCity')
    : origin || destination
      ? targetKec.name || rawShownWeather?.areaName || t('dipml.live.defaultCity')
      : rawShownWeather?.areaName || targetKec.name || t('dipml.live.defaultCity');

  const activeVote = getActiveVote(weatherVotes, targetKec.id, isCustomHour);
  const communityConsensus = getActiveCommunityConsensus(
    context?.communityWeather,
    targetKec.id,
    isCustomHour,
  );

  const overlayCondition: ReportedWeatherCondition | null =
    activeVote && !activeVote.accurate
      ? activeVote.condition
      : !activeVote && communityConsensus?.overrideApplied && communityConsensus.leadingCondition
        ? communityConsensus.leadingCondition
        : null;

  const shownWeather = useMemo(
    () => applyOverlayToDisplay(rawShownWeather, overlayCondition, targetKec),
    [rawShownWeather, overlayCondition, targetKec],
  );

  const shownConditionLabel = overlayCondition
    ? t(`dipml.live.voteOption.${overlayCondition}`)
    : shownWeather
      ? localizeCondition(shownWeather.condition, isId)
      : '';

  useEffect(() => {
    setPickerExpanded(false);
  }, [targetKec.id, activeVote?.votedAt, isCustomHour]);

  useEffect(() => {
    onPickerToggle?.(pickerExpanded);
  }, [pickerExpanded, onPickerToggle]);

  useEffect(() => {
    if (!inline || !pickerExpanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPickerExpanded(false);
        changeButtonRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [inline, pickerExpanded]);

  // Safety invariant: floodZones and BMKG alerts ALWAYS reflect raw feeds, never hidden by a Dry vote.
  const floods = context?.floods?.available ? context.floods : null;
  const floodCount = floods?.activeCount ?? 0;
  const alerts = useMemo(
    () => alertsMatchingDisplay(context?.alerts, rawShownWeather ?? shownWeather, hasRegionsPair),
    [context?.alerts, rawShownWeather, shownWeather, hasRegionsPair],
  );
  const alertCount = alerts.length;
  const anyHazard = floodCount > 0 || alertCount > 0;
  const showDryDuringBmkgAlert = alertCount > 0 && activeVote?.condition === 'dry';

  const communityText = useMemo(() => {
    if (isCustomHour || !communityConsensus || !communityConsensus.leadingCondition) return null;
    const count = communityConsensus.leadingVotes || communityConsensus.totalVotes;
    if (communityConsensus.overrideApplied) {
      return t('dipml.live.communityLabel', { count });
    }
    return t('dipml.live.communityNearby', {
      count,
      condition: t(`dipml.live.voteOption.${communityConsensus.leadingCondition}`),
    });
  }, [isCustomHour, communityConsensus, t]);

  const activeJakartaHour =
    departureHour !== null && departureHour !== undefined
      ? departureHour
      : resolveJakartaHour(rawShownWeather?.observedAt ?? shownWeather?.observedAt, context?.fetchedAt);

  const targetMood = resolveWeatherMood({
    available: Boolean(shownWeather?.available),
    weatherCode: shownWeather?.weatherCode ?? null,
    condition: shownWeather?.condition ?? '',
    isRaining: Boolean(shownWeather?.isRaining),
    isHeavyRain: Boolean(shownWeather?.isHeavyRain),
    jakartaHour: activeJakartaHour,
  });

  useEffect(() => {
    if (currentMoodRef.current === null) {
      currentMoodRef.current = targetMood;
      frontSlotRef.current = 'a';
      setFrontSlot('a');
      setSlotMoods({ a: targetMood, b: targetMood });
      return;
    }
    if (currentMoodRef.current === targetMood) return;
    currentMoodRef.current = targetMood;
    const nextSlot = frontSlotRef.current === 'a' ? 'b' : 'a';
    frontSlotRef.current = nextSlot;
    setSlotMoods((prev) => ({ ...prev, [nextSlot]: targetMood }));
    setFrontSlot(nextSlot);
  }, [targetMood]);

  const observedClock =
    formatObservedClock(rawShownWeather?.observedAt ?? null) ??
    formatObservedClock(context?.fetchedAt ?? null);

  const tempRounded =
    rawShownWeather && rawShownWeather.tempC !== null && Number.isFinite(rawShownWeather.tempC)
      ? Math.round(rawShownWeather.tempC)
      : null;

  const humidityRounded =
    rawShownWeather &&
    rawShownWeather.humidityPct !== null &&
    Number.isFinite(rawShownWeather.humidityPct)
      ? Math.round(rawShownWeather.humidityPct)
      : null;

  const handleConfirmYes = () => {
    if (!onVoteWeather || !rawShownWeather?.available) return;
    setPickerExpanded(false);
    onVoteWeather({
      kecamatanId: targetKec.id,
      kecamatanName: targetKec.name,
      kota: targetKec.kota,
      accurate: true,
      condition: inferPredictedCondition(rawShownWeather),
      predictedCondition: rawShownWeather.condition,
    });
  };

  const handleSelectCondition = (condition: ReportedWeatherCondition) => {
    if (!onVoteWeather) return;
    setPickerExpanded(false);
    onVoteWeather({
      kecamatanId: targetKec.id,
      kecamatanName: targetKec.name,
      kota: targetKec.kota,
      accurate: false,
      condition,
      predictedCondition: rawShownWeather?.available ? rawShownWeather.condition : null,
    });
  };

  const renderVoteFooter = () => {
    if (!onVoteWeather) return null;

    const footerBg = pickerExpanded
      ? 'bg-[rgba(6,16,32,0.36)]'
      : 'bg-[rgba(6,16,32,0.28)]';
    const footerPad = inline ? 'px-3.5 py-2' : 'px-4 py-2.5';

    // Flat translucent strip — intentionally zero backdrop-blur-* for mobile GPU safety.
    return (
      <div
        className={`@container relative z-10 border-t border-white/15 transition-colors duration-150 ${footerBg} ${footerPad}`}
      >
        {isCustomHour ? (
          <div className="flex min-h-[24px] items-center justify-between gap-2 text-[11.5px] font-medium text-white/80">
            <span>{t('dipml.live.voteLiveOnly')}</span>
          </div>
        ) : activeVote && !pickerExpanded ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-semibold leading-tight text-white">
                <Check className="h-3.5 w-3.5 shrink-0 text-white" aria-hidden="true" />
                <span className="truncate">
                  {activeVote.accurate
                    ? t('dipml.live.voteConfirmed')
                    : t('dipml.live.voteOverride', {
                        condition: t(`dipml.live.voteOption.${activeVote.condition}`),
                      })}
                </span>
              </div>
              {activeVote.syncState === 'shared' && (
                <span className="truncate pl-5 text-[10.5px] font-medium leading-tight text-white/80">
                  {t('dipml.live.voteSharedHint', { area: targetAreaLabel })}
                </span>
              )}
              {activeVote.syncState === 'local_only' && (
                <span className="truncate pl-5 text-[10.5px] font-medium leading-tight text-white/80">
                  {t('dipml.live.voteLocalHint')}
                </span>
              )}
            </div>

            {onUndoWeatherVote && (
              <button
                type="button"
                onClick={() => onUndoWeatherVote(activeVote.kecamatanId)}
                className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-full border border-white/25 bg-white/15 px-3 text-[11.5px] font-semibold text-white transition-colors hover:bg-white/24 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white lg:min-h-[28px] lg:px-2.5"
              >
                {t('dipml.live.undo')}
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-col">
            {!pickerExpanded && (
              <div className="flex items-center justify-between gap-2">
                <p className="m-0 min-w-0 text-[11.5px] font-medium leading-tight text-white/95">
                  {rawShownWeather?.available
                    ? t('dipml.live.votePrompt', { area: targetAreaLabel })
                    : t('dipml.live.votePromptNoFeed', { area: targetAreaLabel })}
                </p>

                <div className="flex shrink-0 items-center gap-1.5">
                  {rawShownWeather?.available && (
                    <button
                      type="button"
                      aria-pressed={false}
                      aria-label={t('dipml.live.voteYesAria', {
                        condition: localizeCondition(rawShownWeather.condition, isId),
                        area: targetAreaLabel,
                      })}
                      onClick={handleConfirmYes}
                      className="inline-flex min-h-[44px] items-center justify-center whitespace-nowrap rounded-full border border-white/25 bg-white/15 px-3 text-[11.5px] font-semibold text-white transition-colors hover:bg-white/24 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white lg:min-h-[28px] lg:px-2.5"
                    >
                      {t('dipml.live.voteYes')}
                    </button>
                  )}
                  <button
                    ref={changeButtonRef}
                    type="button"
                    aria-expanded={pickerExpanded}
                    onClick={() => setPickerExpanded(true)}
                    className="inline-flex min-h-[44px] items-center justify-center whitespace-nowrap rounded-full border border-white/25 bg-white/15 px-3 text-[11.5px] font-semibold text-white transition-colors hover:bg-white/24 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white lg:min-h-[28px] lg:px-2.5"
                  >
                    {t('dipml.live.voteChange')}
                  </button>
                </div>
              </div>
            )}

            <div
              aria-hidden={!pickerExpanded}
              className={`grid transition-[grid-template-rows,opacity] duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                pickerExpanded
                  ? 'grid-rows-[1fr] opacity-100'
                  : 'pointer-events-none invisible grid-rows-[0fr] opacity-0'
              }`}
            >
              <div className="overflow-hidden">
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 text-[11.5px] font-semibold leading-tight text-white">
                      {t('dipml.live.votePickerTitle', { area: targetAreaLabel })}
                    </span>
                    <button
                      type="button"
                      tabIndex={pickerExpanded ? 0 : -1}
                      onClick={() => {
                        setPickerExpanded(false);
                        changeButtonRef.current?.focus();
                      }}
                      className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-full px-2.5 text-[11.5px] font-semibold text-white/90 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white lg:min-h-[26px] lg:px-2"
                    >
                      {t('dipml.live.voteCancel')}
                    </button>
                  </div>

                  <div
                    role="group"
                    aria-label={t('dipml.live.votePickerTitle', { area: targetAreaLabel })}
                    className={
                      inline
                        ? 'grid grid-cols-2 gap-1.5 @[330px]:grid-cols-4'
                        : 'grid grid-cols-2 gap-1.5'
                    }
                  >
                    {WEATHER_VOTE_OPTIONS.map((opt) => {
                      const isSelected = Boolean(
                        activeVote && !activeVote.accurate && activeVote.condition === opt,
                      );
                      return (
                        <button
                          key={opt}
                          type="button"
                          tabIndex={pickerExpanded ? 0 : -1}
                          aria-pressed={isSelected}
                          onClick={() => handleSelectCondition(opt)}
                          className={`inline-flex min-h-[44px] items-center justify-center rounded-full border px-2 text-center text-[11.5px] font-semibold leading-tight transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white lg:min-h-[30px] ${
                            inline ? '@[330px]:px-1.5 @[330px]:text-[11px]' : ''
                          } ${
                            isSelected
                              ? 'border-white bg-white/95 text-[#1d2530]'
                              : 'border-white/25 bg-white/15 text-white hover:bg-white/24'
                          }`}
                        >
                          {t(`dipml.live.voteOption.${opt}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderStartEndTabs = (compactTabs: boolean) =>
    hasRegionsPair ? (
      <div
        role="tablist"
        aria-label={t('dipml.live.regionSwitcherAria')}
        className={`relative grid shrink-0 grid-cols-2 rounded-full border border-white/28 p-0.5 font-bold backdrop-blur-md ${
          compactTabs ? 'text-[11px]' : 'text-[12px]'
        }`}
        style={{ backgroundColor: 'rgba(6, 16, 32, 0.38)' }}
      >
        <span
          aria-hidden="true"
          className="absolute bottom-0.5 left-0.5 top-0.5 w-[calc(50%-2px)] rounded-full shadow-sm transition-transform duration-200 ease-out motion-reduce:transition-none"
          style={{
            backgroundColor: 'rgba(255, 255, 255, 0.95)',
            transform: activeSide === 'end' ? 'translateX(100%)' : 'translateX(0%)',
          }}
        />
        <button
          type="button"
          role="tab"
          aria-selected={activeSide === 'start'}
          onClick={() => setActiveSide('start')}
          className={`relative z-10 whitespace-nowrap rounded-full transition-colors before:absolute before:-inset-y-2 before:inset-x-0 before:content-[''] ${
            compactTabs ? 'min-h-[24px] min-w-[50px] px-2 py-0.5' : 'min-h-[28px] px-3 py-0.5'
          }`}
          style={{
            color: activeSide === 'start' ? '#1d2530' : 'rgba(255, 255, 255, 0.88)',
          }}
        >
          {t('dipml.live.startTab')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSide === 'end'}
          onClick={() => setActiveSide('end')}
          className={`relative z-10 whitespace-nowrap rounded-full transition-colors before:absolute before:-inset-y-2 before:inset-x-0 before:content-[''] ${
            compactTabs ? 'min-h-[24px] min-w-[50px] px-2 py-0.5' : 'min-h-[28px] px-3 py-0.5'
          }`}
          style={{
            color: activeSide === 'end' ? '#1d2530' : 'rgba(255, 255, 255, 0.88)',
          }}
        >
          {t('dipml.live.endTab')}
        </button>
      </div>
    ) : null;

  const renderToggle = () => (
    <button
      type="button"
      role="switch"
      aria-checked={autoLiveRain}
      aria-label={t('dipml.live.autoRainBoost')}
      title={t('dipml.live.autoRainBoostHint')}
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
  );

  return (
    <div
      className={`relative w-full overflow-hidden border border-white/25 bg-[#1a2b40] text-white ${
        inline ? 'rounded-[18px]' : 'rounded-[22px]'
      }`}
      style={{
        boxShadow: inline
          ? '0 10px 26px rgba(10, 20, 36, 0.20), 0 1px 4px rgba(10, 20, 36, 0.14)'
          : '0 18px 46px rgba(10, 20, 36, 0.34), 0 2px 10px rgba(10, 20, 36, 0.18)',
      }}
    >
      {/* Dual living atmospheric canvases for smooth Start | End cross-fade */}
      <div
        className={`pointer-events-none absolute inset-0 overflow-hidden ${
          inline ? 'rounded-[18px]' : 'rounded-[22px]'
        }`}
      >
        <div
          className="absolute inset-0 transition-opacity duration-[420ms] ease-out motion-reduce:transition-none"
          style={{ opacity: frontSlot === 'a' ? 1 : 0 }}
        >
          <WeatherAtmosphere mood={slotMoods.a} paused={paused || frontSlot !== 'a'} />
        </div>
        <div
          className="absolute inset-0 transition-opacity duration-[420ms] ease-out motion-reduce:transition-none"
          style={{ opacity: frontSlot === 'b' ? 1 : 0 }}
        >
          <WeatherAtmosphere mood={slotMoods.b} paused={paused || frontSlot !== 'b'} />
        </div>
      </div>

      {/* Subtle top glass specular rim */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-white/10 via-white/55 to-white/15"
      />

      {inline ? (
        /* Compact inline layout inside RouteDetail (~140–185px tall, zero close X) */
        <div className="relative z-10 flex flex-col gap-2 px-3.5 py-3">
          {/* Top bar: Location [↻] | Start | End (or time) */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <div className="min-w-0">
                <h3 className="truncate text-[13px] font-bold leading-tight tracking-[-0.01em] text-white drop-shadow-[0_1px_3px_rgba(6,18,38,0.55)]">
                  {targetAreaLabel}
                </h3>
                {(rawShownWeather?.kotaLabel ?? targetKec.kotaLabel) && (
                  <p className="truncate text-[10.5px] font-medium leading-none text-white/78">
                    {rawShownWeather?.kotaLabel ?? targetKec.kotaLabel}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                aria-label={t('dipml.live.refresh')}
                title={t('dipml.live.refresh')}
                className="relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-white/25 bg-white/18 text-white backdrop-blur-md transition-colors hover:bg-white/28 disabled:opacity-60 before:absolute before:-inset-2.5 before:content-['']"
              >
                <RefreshCw
                  className={`h-3 w-3 shrink-0 ${loading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
              </button>
            </div>

            {hasRegionsPair
              ? renderStartEndTabs(true)
              : observedClock && (
                  <span className="font-num whitespace-nowrap text-[11.5px] font-semibold text-white/95 drop-shadow-[0_1px_3px_rgba(6,18,38,0.58)]">
                    {observedClock}
                  </span>
                )}
          </div>

          {/* Compact Hero row: 38px Temp + Condition/Time | Humidity */}
          <div className="flex items-end justify-between gap-2">
            {shownWeather ? (
              <>
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="font-num text-[38px] font-extrabold leading-[0.9] tracking-[-0.04em] text-white drop-shadow-[0_2px_10px_rgba(6,16,32,0.42)]">
                    {tempRounded !== null ? `${tempRounded}°` : '--°'}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-[13.5px] font-bold leading-tight text-white drop-shadow-[0_1px_3px_rgba(6,16,32,0.48)]">
                      {shownConditionLabel}
                    </p>
                    {observedClock && (
                      <p className="font-num text-[11px] font-medium text-white/88">
                        {observedClock} WIB
                      </p>
                    )}
                    {communityText && (
                      <p className="truncate text-[10.5px] font-medium text-white/82">
                        {communityText}
                      </p>
                    )}
                  </div>
                </div>

                {humidityRounded !== null && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/25 bg-black/24 px-2 py-0.5 text-[11.5px] font-semibold text-white backdrop-blur-md">
                    <Droplets className="h-3 w-3 shrink-0 text-white/92" aria-hidden="true" />
                    <span className="font-num">{humidityRounded}%</span>
                  </span>
                )}
              </>
            ) : (
              <div className="flex flex-col gap-0.5 py-0.5">
                <div className="flex items-baseline gap-2">
                  <span className="font-num text-[28px] font-extrabold leading-none text-white/90">
                    --°
                  </span>
                  <p className="text-[12.5px] font-semibold text-white/86">
                    {t('dipml.live.weatherUnavailableShort')}
                  </p>
                </div>
                {communityText && (
                  <p className="truncate text-[10.5px] font-medium text-white/82">
                    {communityText}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Slim bottom row: flood/alert strip + compact Auto rain toggle */}
          {anyHazard ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-col gap-1 rounded-[12px] border border-[#fca5a5]/45 bg-[#9f2222]/48 px-2.5 py-1.5 backdrop-blur-md">
                {floodCount > 0 && (
                  <div className="flex items-center justify-between gap-2 text-[11.5px] font-bold text-white">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-[#fb7185] shadow-[0_0_8px_rgba(251,113,133,0.95)]"
                        aria-hidden="true"
                      />
                      <span className="truncate tabular-nums">
                        {t('dipml.live.floodActiveShort', { count: floodCount })}
                        {floods && floods.zones.length > 0
                          ? ` · ${floods.zones[0].name}`
                          : ''}
                      </span>
                    </span>
                    {floods && (
                      <span className="shrink-0 rounded-full bg-white/18 px-1.5 py-0.5 text-[10px] font-bold text-white">
                        {t(`dipml.severity.${floods.maxSeverity}`)}
                      </span>
                    )}
                  </div>
                )}
                {alertCount > 0 && (
                  <div className="flex items-center justify-between gap-2 text-[11.5px] font-bold text-white">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-[#fbbf24] shadow-[0_0_8px_rgba(251,191,36,0.9)]"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {alerts[0].event || alerts[0].title}
                        {alerts[0].kecamatan.length > 0
                          ? ` · ${alerts[0].kecamatan.slice(0, 2).join(', ')}`
                          : ''}
                      </span>
                    </span>
                    {showDryDuringBmkgAlert && (
                      <span className="shrink-0 rounded-full border border-[#fbbf24]/45 bg-[#fbbf24]/25 px-1.5 py-0.5 text-[10px] font-bold text-[#fef3c7]">
                        {t('dipml.live.bmkgStillActive')}
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div
                title={t('dipml.live.autoRainBoostHint')}
                className="inline-flex w-fit max-w-full self-start items-center gap-3 rounded-[12px] border border-white/22 bg-black/22 py-1 pl-2.5 pr-1 backdrop-blur-md"
              >
                <span className="whitespace-nowrap text-[11.5px] font-semibold text-white/95">
                  {t('dipml.live.autoRainBoost')}
                </span>
                {renderToggle()}
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {!floods && (
                <div className="inline-flex min-w-0 items-center gap-1.5 rounded-[12px] border border-white/22 bg-black/20 px-2.5 py-1 text-[11.5px] font-medium text-white/85 backdrop-blur-md">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full bg-white/45"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {t('dipml.live.floodUnavailableShort')}
                  </span>
                </div>
              )}

              <div
                title={t('dipml.live.autoRainBoostHint')}
                className="inline-flex w-fit max-w-full shrink-0 self-start items-center gap-3 rounded-[12px] border border-white/22 bg-black/20 py-0.5 pl-2.5 pr-1 text-[11.5px] font-semibold text-white backdrop-blur-md"
              >
                <span className="whitespace-nowrap">{t('dipml.live.autoRainBoost')}</span>
                {renderToggle()}
              </div>
            </div>
          )}
        </div>
      ) : (
        /* Full popover card layout */
        <div className="relative z-10 flex flex-col gap-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-[14px] font-bold leading-tight tracking-[-0.01em] text-white drop-shadow-[0_1px_3px_rgba(6,18,38,0.55)]">
                  {targetAreaLabel}
                </h3>
                {(rawShownWeather?.kotaLabel ?? targetKec.kotaLabel) && (
                  <p className="truncate text-[11px] font-medium leading-none text-white/78">
                    {rawShownWeather?.kotaLabel ?? targetKec.kotaLabel}
                  </p>
                )}
              </div>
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
              {onClose && (
                <button
                  type="button"
                  aria-label={t('common.close')}
                  onClick={onClose}
                  className="relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/24 bg-black/22 text-white/95 backdrop-blur-md transition-colors hover:bg-black/36 before:absolute before:-inset-2 before:content-['']"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {renderStartEndTabs(false)}

          <div className="flex items-end justify-between gap-3 py-0.5">
            {shownWeather ? (
              <>
                <div className="flex flex-col gap-0.5">
                  <div className="font-num text-[52px] font-extrabold leading-[0.94] tracking-[-0.045em] text-white drop-shadow-[0_3px_12px_rgba(6,16,32,0.34)]">
                    {tempRounded !== null ? `${tempRounded}°` : '--°'}
                  </div>
                  <p className="mt-1 text-[14.5px] font-bold tracking-[-0.01em] text-white/96 drop-shadow-[0_1px_3px_rgba(0,0,0,0.28)]">
                    {shownConditionLabel}
                  </p>
                  {communityText && (
                    <p className="text-[11px] font-medium text-white/82">
                      {communityText}
                    </p>
                  )}
                </div>

                {humidityRounded !== null && (
                  <div className="mb-1 inline-flex shrink-0 items-center gap-1 rounded-full border border-white/25 bg-white/18 px-2.5 py-1 text-[12px] font-semibold text-white backdrop-blur-md">
                    <Droplets className="h-3.5 w-3.5 shrink-0 text-white/92" aria-hidden="true" />
                    <span className="font-num">{humidityRounded}%</span>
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
                {communityText && (
                  <p className="text-[11px] font-medium text-white/82">
                    {communityText}
                  </p>
                )}
              </div>
            )}
          </div>

          {(anyHazard || !floods) && (
            <div
              className={`flex flex-col gap-1.5 rounded-[14px] border px-3 py-2.5 backdrop-blur-md ${
                anyHazard
                  ? 'border-[#fca5a5]/45 bg-[#9f2222]/45'
                  : 'border-white/24 bg-black/18'
              }`}
            >
              {anyHazard ? (
                <>
                  {floodCount > 0 && (
                    <div className="flex flex-col gap-0.5">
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
                        {floods && (
                          <span className="rounded-full bg-white/18 px-2 py-0.5 text-[10.5px] font-bold text-white">
                            {t(`dipml.severity.${floods.maxSeverity}`)}
                          </span>
                        )}
                      </div>
                      {floods && (
                        <p className="truncate pl-4 text-[11.5px] font-medium text-white/88">
                          {floods.zones
                            .slice(0, 2)
                            .map((z) => z.name)
                            .join(' · ')}
                        </p>
                      )}
                    </div>
                  )}

                  {alertCount > 0 && (
                    <div className="flex flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex min-w-0 items-center gap-2 text-[12px] font-bold text-white">
                          <span
                            className="h-2 w-2 shrink-0 rounded-full bg-[#fbbf24] shadow-[0_0_8px_rgba(251,191,36,0.85)]"
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            {alerts[0].event || alerts[0].title}
                          </span>
                        </span>
                        {showDryDuringBmkgAlert && (
                          <span className="shrink-0 rounded-full border border-[#fbbf24]/45 bg-[#fbbf24]/25 px-1.5 py-0.5 text-[10px] font-bold text-[#fef3c7]">
                            {t('dipml.live.bmkgStillActive')}
                          </span>
                        )}
                      </div>
                      {alerts[0].kecamatan.length > 0 && (
                        <p className="truncate pl-4 text-[11px] font-medium text-white/86">
                          {alerts[0].kecamatan.slice(0, 3).join(', ')}
                        </p>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="flex items-center gap-2 text-[12px] font-medium text-white/85">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-white/45" aria-hidden="true" />
                  <span>{t('dipml.live.floodUnavailableShort')}</span>
                </div>
              )}
            </div>
          )}

          <div
            title={t('dipml.live.autoRainBoostHint')}
            className="inline-flex w-fit max-w-full self-start items-center gap-3 rounded-[14px] border border-white/24 bg-black/18 py-1.5 pl-3 pr-1 backdrop-blur-md"
          >
            <span className="whitespace-nowrap text-[12.5px] font-semibold text-white">
              {t('dipml.live.autoRainBoost')}
            </span>
            {renderToggle()}
          </div>
        </div>
      )}

      {renderVoteFooter()}
    </div>
  );
}

export function LiveContextPill({
  context,
  loading,
  autoLiveRain,
  onToggleAutoLiveRain,
  onRefresh,
  origin = null,
  destination = null,
  origPreferredKota,
  destPreferredKota,
  departureHour = null,
  hasCustomDepartureHour,
  weatherVotes,
  onVoteWeather,
  onUndoWeatherVote,
  compact = false,
}: LiveContextPillProps) {
  const { t, i18n } = useTranslation();
  const isId = i18n.language === 'id';
  const [open, setOpen] = useState(false);
  const [pickerExpanded, setPickerExpanded] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; width: number }>({
    top: 120,
    left: 12,
    width: 312,
  });

  const isCustomHour =
    hasCustomDepartureHour ?? (departureHour !== null && departureHour !== undefined);

  const {
    startDisplay: rawStartDisplay,
    endDisplay: rawEndDisplay,
    startKecId,
    endKecId,
    hasRegionsPair,
  } = useLiveWeatherEndpoints(
    context,
    origin,
    destination,
    departureHour,
    origPreferredKota,
    destPreferredKota,
  );

  const startTarget = useMemo(
    () =>
      resolveDisplayTargetKec(
        context,
        origin,
        destination,
        'start',
        hasRegionsPair,
        origPreferredKota,
        destPreferredKota,
      ),
    [context, origin, destination, hasRegionsPair, origPreferredKota, destPreferredKota],
  );
  const endTarget = useMemo(
    () =>
      resolveDisplayTargetKec(
        context,
        origin,
        destination,
        'end',
        hasRegionsPair,
        origPreferredKota,
        destPreferredKota,
      ),
    [context, origin, destination, hasRegionsPair, origPreferredKota, destPreferredKota],
  );

  const startVote = getActiveVote(weatherVotes, startKecId, isCustomHour);
  const endVote = getActiveVote(weatherVotes, endKecId, isCustomHour);
  const startCommunity = getActiveCommunityConsensus(
    context?.communityWeather,
    startKecId,
    isCustomHour,
  );
  const endCommunity = getActiveCommunityConsensus(
    context?.communityWeather,
    endKecId,
    isCustomHour,
  );

  const startOverride =
    startVote && !startVote.accurate
      ? startVote.condition
      : !startVote && startCommunity?.overrideApplied && startCommunity.leadingCondition
        ? startCommunity.leadingCondition
        : null;
  const endOverride =
    endVote && !endVote.accurate
      ? endVote.condition
      : !endVote && endCommunity?.overrideApplied && endCommunity.leadingCondition
        ? endCommunity.leadingCondition
        : null;

  const startDisplay = useMemo(
    () => applyOverlayToDisplay(rawStartDisplay, startOverride, startTarget),
    [rawStartDisplay, startOverride, startTarget],
  );
  const endDisplay = useMemo(
    () => applyOverlayToDisplay(rawEndDisplay, endOverride, endTarget),
    [rawEndDisplay, endOverride, endTarget],
  );
  const isWeatherSplit = Boolean(
    hasRegionsPair &&
      startDisplay &&
      endDisplay &&
      (startDisplay.isRaining !== endDisplay.isRaining ||
        startDisplay.isHeavyRain !== endDisplay.isHeavyRain),
  );

  const floods = context?.floods?.available ? context.floods : null;
  const floodCount = floods?.activeCount ?? 0;
  const alertCount = useMemo(
    () => alertsMatchingDisplay(context?.alerts, rawStartDisplay ?? startDisplay, hasRegionsPair).length,
    [context?.alerts, rawStartDisplay, startDisplay, hasRegionsPair],
  );
  const anyHazard = floodCount > 0 || alertCount > 0;

  const pillWeather = startDisplay;
  const isRaining = Boolean(
    pillWeather?.isRaining || (hasRegionsPair && endDisplay?.isRaining),
  );
  const isHeavyRain = Boolean(
    pillWeather?.isHeavyRain || (hasRegionsPair && endDisplay?.isHeavyRain),
  );

  const activeJakartaHour =
    departureHour !== null && departureHour !== undefined
      ? departureHour
      : resolveJakartaHour(rawStartDisplay?.observedAt ?? pillWeather?.observedAt, context?.fetchedAt);

  const targetMood = resolveWeatherMood({
    available: Boolean(pillWeather?.available),
    weatherCode: pillWeather?.weatherCode ?? null,
    condition: pillWeather?.condition ?? '',
    isRaining: Boolean(pillWeather?.isRaining),
    isHeavyRain: Boolean(pillWeather?.isHeavyRain),
    jakartaHour: activeJakartaHour,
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

    const baseEstHeight = hasRegionsPair ? 392 : 354;
    const estHeight = Math.min(vh - margin * 2, pickerExpanded ? baseEstHeight + 68 : baseEstHeight);
    const openAbove = rect.bottom + 8 + estHeight > vh - margin && rect.top - 8 > estHeight * 0.65;
    const top = openAbove
      ? Math.max(margin, rect.top - Math.min(estHeight, rect.top - margin) - 6)
      : Math.max(margin, Math.min(vh - margin - estHeight, rect.bottom + 6));

    setPopoverPos({
      top: Math.round(top),
      left: Math.round(left),
      width: Math.round(width),
    });
  };

  useEffect(() => {
    if (!open) setPickerExpanded(false);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = window.requestAnimationFrame(() => updatePosition());
    return () => window.cancelAnimationFrame(raf);
  }, [open, hasRegionsPair, pickerExpanded]);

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
  }, [open, hasRegionsPair, pickerExpanded]);

  const pillTemp =
    pillWeather && pillWeather.tempC !== null && Number.isFinite(pillWeather.tempC)
      ? Math.round(pillWeather.tempC)
      : null;

  const pillText = pillWeather
    ? hasRegionsPair && isWeatherSplit && startDisplay && endDisplay
      ? compact
        ? `${rainShortWord(startDisplay, isId)}→${rainShortWord(endDisplay, isId)}`
        : `${rainShortWord(startDisplay, isId)} → ${rainShortWord(endDisplay, isId)}`
      : compact
        ? pillTemp !== null
          ? `${pillTemp}°`
          : shortenCondition(pillWeather.condition, isId)
        : pillTemp !== null
          ? `${shortenCondition(pillWeather.condition, isId)} ${pillTemp}°`
          : shortenCondition(pillWeather.condition, isId)
    : loading
      ? t('dipml.live.loading')
      : t('dipml.live.offlineShort');

  const pillTone =
    anyHazard
      ? 'border-[#b93a32]/30 bg-[#f9e6e5] text-[#8f1f1f] hover:bg-[#f2d6d5]'
      : isHeavyRain
        ? 'border-[#b45309]/35 bg-[#faeedc] text-[#8a4a04] hover:bg-[#f5e3c6]'
        : isRaining
          ? 'border-accent/35 bg-[#e6eef3] text-[#1d4058] hover:bg-[#d8e5ee]'
          : !pillWeather && !loading
            ? 'border-line bg-paper text-muted hover:bg-surface/75'
            : 'border-line bg-card/96 text-ink hover:bg-surface/65';

  const statusDotColor =
    anyHazard
      ? 'bg-[#c83e37]'
      : isHeavyRain
        ? 'bg-[#b45309]'
        : isRaining
          ? 'bg-[#2c5877]'
          : pillWeather
            ? 'bg-[#10b981]'
            : 'bg-muted/60';

  const PillIcon = !pillWeather && !loading
    ? CloudOff
    : isRaining
      ? CloudRain
      : targetMood === 'clear_night'
        ? Moon
        : targetMood === 'clear_day'
          ? Sun
          : Cloud;

  const totalAlerts = floodCount + alertCount;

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
        {totalAlerts > 0 && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#b93a32]/14 px-1.5 py-0.5 text-[10.5px] font-bold text-[#9f2222] tabular-nums">
            <Waves className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{totalAlerts}</span>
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
            }}
            className="fixed z-50 max-h-[calc(100dvh-24px)] overflow-y-auto overscroll-contain rounded-[22px]"
          >
            <LiveWeatherCard
              context={context}
              loading={loading}
              autoLiveRain={autoLiveRain}
              onToggleAutoLiveRain={onToggleAutoLiveRain}
              onRefresh={onRefresh}
              origin={origin}
              destination={destination}
              origPreferredKota={origPreferredKota}
              destPreferredKota={destPreferredKota}
              departureHour={departureHour}
              hasCustomDepartureHour={isCustomHour}
              weatherVotes={weatherVotes}
              onVoteWeather={onVoteWeather}
              onUndoWeatherVote={onUndoWeatherVote}
              onPickerToggle={setPickerExpanded}
              onClose={() => setOpen(false)}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
