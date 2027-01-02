import { DEFAULT_PREFERENCES } from '../engine/router';
import type {
  JakartaRegionId,
  Lang,
  LocalWeatherVote,
  LocalWeatherVoteMap,
  MistakeReport,
  Preferences,
  ReportedWeatherCondition,
  RouteEndpoint,
} from '../types';

const KEYS = {
  preferences: 'dipjkt_preferences',
  lang: 'dipjkt_lang',
  recentTrips: 'dipjkt_recent_trips',
  mistakeReports: 'dipjkt_mistake_reports',
  weatherVotes: 'dipjkt_weather_votes_v1',
  voterToken: 'dipjkt_voter_token_v1',
} as const;

export const WEATHER_VOTES_KEY = KEYS.weatherVotes;
export const WEATHER_VOTE_TTL_MS = 30 * 60 * 1000;

const VALID_KOTA = new Set<JakartaRegionId>(['pusat', 'selatan', 'barat', 'timur', 'utara']);
const VALID_CONDITIONS = new Set<ReportedWeatherCondition>([
  'dry',
  'light_rain',
  'heavy_rain',
  'thunderstorm',
]);
const VALID_SYNC_STATES = new Set<LocalWeatherVote['syncState']>([
  'pending',
  'shared',
  'local_only',
]);
const VOTER_TOKEN_RE = /^[0-9a-f]{32}$/;

let memoryVoterToken: string | null = null;

const MAX_RECENT_TRIPS = 8;
const MAX_REPORTS = 50;

export interface RecentTrip {
  id: string;
  origin: RouteEndpoint;
  destination: RouteEndpoint;
  timestamp: string;
}

function safeGetItem(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(key: string, value: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    // Storage full or disabled (private browsing) — ignore silently.
  }
}

function safeRemoveItem(key: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage access errors.
  }
}

export function loadPreferences(): Preferences {
  const raw = safeGetItem(KEYS.preferences);
  if (!raw) return { ...DEFAULT_PREFERENCES };
  try {
    const parsed = JSON.parse(raw) as Partial<Preferences>;
    return {
      maxWalkMeters:
        typeof parsed.maxWalkMeters === 'number' && Number.isFinite(parsed.maxWalkMeters)
          ? Math.max(100, parsed.maxWalkMeters)
          : DEFAULT_PREFERENCES.maxWalkMeters,
      allowOjolMoto:
        typeof parsed.allowOjolMoto === 'boolean'
          ? parsed.allowOjolMoto
          : DEFAULT_PREFERENCES.allowOjolMoto,
      allowOjolCar:
        typeof parsed.allowOjolCar === 'boolean'
          ? parsed.allowOjolCar
          : DEFAULT_PREFERENCES.allowOjolCar,
      maxBudgetIdr:
        parsed.maxBudgetIdr === null ||
        (typeof parsed.maxBudgetIdr === 'number' && Number.isFinite(parsed.maxBudgetIdr))
          ? parsed.maxBudgetIdr
          : DEFAULT_PREFERENCES.maxBudgetIdr,
      maxTransfers:
        parsed.maxTransfers === null ||
        (typeof parsed.maxTransfers === 'number' && Number.isFinite(parsed.maxTransfers))
          ? parsed.maxTransfers
          : DEFAULT_PREFERENCES.maxTransfers,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function savePreferences(preferences: Preferences): void {
  safeSetItem(KEYS.preferences, JSON.stringify(preferences));
}

export function resetPreferences(): Preferences {
  const defaults = { ...DEFAULT_PREFERENCES };
  savePreferences(defaults);
  return defaults;
}

export function loadLang(): Lang {
  const raw = safeGetItem(KEYS.lang);
  return raw === 'id' ? 'id' : 'en';
}

export function saveLang(lang: Lang): void {
  safeSetItem(KEYS.lang, lang);
}

export function loadRecentTrips(): RecentTrip[] {
  const raw = safeGetItem(KEYS.recentTrips);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_RECENT_TRIPS).filter((item): item is RecentTrip => {
      return (
        Boolean(item) &&
        typeof item.id === 'string' &&
        item.origin &&
        Array.isArray(item.origin.coord) &&
        item.destination &&
        Array.isArray(item.destination.coord)
      );
    });
  } catch {
    return [];
  }
}

function tripFingerprint(origin: RouteEndpoint, destination: RouteEndpoint): string {
  const oKey = `${origin.label.toLowerCase()}|${origin.coord[0].toFixed(3)},${origin.coord[1].toFixed(3)}`;
  const dKey = `${destination.label.toLowerCase()}|${destination.coord[0].toFixed(3)},${destination.coord[1].toFixed(3)}`;
  return `${oKey}->${dKey}`;
}

export function saveRecentTrip(
  origin: RouteEndpoint,
  destination: RouteEndpoint,
): RecentTrip[] {
  const current = loadRecentTrips();
  const fp = tripFingerprint(origin, destination);
  const filtered = current.filter((t) => tripFingerprint(t.origin, t.destination) !== fp);
  const next: RecentTrip[] = [
    {
      id: `trip-${Date.now().toString(36)}`,
      origin,
      destination,
      timestamp: new Date().toISOString(),
    },
    ...filtered,
  ].slice(0, MAX_RECENT_TRIPS);

  safeSetItem(KEYS.recentTrips, JSON.stringify(next));
  return next;
}

export function clearRecentTrips(): void {
  safeRemoveItem(KEYS.recentTrips);
}

export function loadMistakeReports(): MistakeReport[] {
  const raw = safeGetItem(KEYS.mistakeReports);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((r): r is MistakeReport => Boolean(r && typeof r.id === 'string'));
  } catch {
    return [];
  }
}

export function saveMistakeReport(
  input: Omit<MistakeReport, 'id' | 'createdAt'>,
): MistakeReport {
  const report: MistakeReport = {
    ...input,
    id: `rpt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
  };
  const next = [report, ...loadMistakeReports()].slice(0, MAX_REPORTS);
  safeSetItem(KEYS.mistakeReports, JSON.stringify(next));
  return report;
}

export function clearMistakeReports(): void {
  safeRemoveItem(KEYS.mistakeReports);
}

function isValidLocalWeatherVote(value: unknown, nowMs: number): value is LocalWeatherVote {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<LocalWeatherVote>;
  if (
    typeof v.kecamatanId !== 'string' ||
    !v.kecamatanId.trim() ||
    typeof v.kecamatanName !== 'string' ||
    !v.kecamatanName.trim() ||
    typeof v.kota !== 'string' ||
    !VALID_KOTA.has(v.kota as JakartaRegionId) ||
    typeof v.accurate !== 'boolean' ||
    typeof v.condition !== 'string' ||
    !VALID_CONDITIONS.has(v.condition as ReportedWeatherCondition) ||
    !(v.predictedCondition === null || typeof v.predictedCondition === 'string') ||
    v.source !== 'user_vote' ||
    typeof v.votedAt !== 'string' ||
    typeof v.expiresAt !== 'string' ||
    typeof v.syncState !== 'string' ||
    !VALID_SYNC_STATES.has(v.syncState as LocalWeatherVote['syncState'])
  ) {
    return false;
  }
  const expMs = Date.parse(v.expiresAt);
  return Number.isFinite(expMs) && expMs > nowMs;
}

function pruneExpiredWeatherVotes(
  votes: LocalWeatherVoteMap,
  nowMs: number,
): { pruned: LocalWeatherVoteMap; changed: boolean } {
  const pruned: LocalWeatherVoteMap = {};
  let changed = false;
  for (const [key, entry] of Object.entries(votes)) {
    if (isValidLocalWeatherVote(entry, nowMs) && entry.kecamatanId === key) {
      pruned[key] = entry;
    } else {
      changed = true;
    }
  }
  return { pruned, changed };
}

/** Load persisted per-kecamatan weather votes, pruning expired or invalid entries on read. */
export function loadWeatherVotes(nowMs = Date.now()): LocalWeatherVoteMap {
  const raw = safeGetItem(KEYS.weatherVotes);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      safeRemoveItem(KEYS.weatherVotes);
      return {};
    }
    const { pruned, changed } = pruneExpiredWeatherVotes(parsed as LocalWeatherVoteMap, nowMs);
    if (changed) {
      if (Object.keys(pruned).length > 0) {
        safeSetItem(KEYS.weatherVotes, JSON.stringify(pruned));
      } else {
        safeRemoveItem(KEYS.weatherVotes);
      }
    }
    return pruned;
  } catch {
    safeRemoveItem(KEYS.weatherVotes);
    return {};
  }
}

/** Persist per-kecamatan weather votes after pruning expired entries. */
export function saveWeatherVotes(votes: LocalWeatherVoteMap, nowMs = Date.now()): void {
  const { pruned } = pruneExpiredWeatherVotes(votes, nowMs);
  if (Object.keys(pruned).length === 0) {
    safeRemoveItem(KEYS.weatherVotes);
    return;
  }
  safeSetItem(KEYS.weatherVotes, JSON.stringify(pruned));
}

function generateVoterToken(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** Return a persistent opaque 32-char crypto-random hex voter token for idempotent vote upserts. */
export function getOrCreateVoterToken(): string {
  const existing = safeGetItem(KEYS.voterToken);
  if (existing && VOTER_TOKEN_RE.test(existing)) {
    memoryVoterToken = existing;
    return existing;
  }
  if (memoryVoterToken && VOTER_TOKEN_RE.test(memoryVoterToken)) {
    return memoryVoterToken;
  }
  const token = generateVoterToken();
  memoryVoterToken = token;
  safeSetItem(KEYS.voterToken, token);
  return token;
}
