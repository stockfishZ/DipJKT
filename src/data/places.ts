import rawPlaces from '../../data/places.json';
import { haversineMeters } from '../engine/geo';
import type { JakartaRegionId, Place, PlacesPayload, QuickTrip, Stop } from '../types';
import { MAINLAND_KECAMATAN } from './kecamatan';
import { LINE_BY_ID, STOPS } from './transitNetwork';

export type { QuickTrip };

/**
 * Single-source-of-truth curated Core DKI Jakarta places loaded from `data/places.json`,
 * augmented at module load with the 42 mainland kecamatan (`data/jakarta_kecamatan.json`)
 * and all deduplicated real transit stops/halte/stations from `STOPS` (`data/transit_network.json`).
 */
export const PLACES_PAYLOAD = rawPlaces as PlacesPayload;

export const PLACES: Place[] = PLACES_PAYLOAD.places;

const PLACE_BY_ID = new Map(PLACES.map((p) => [p.id, p]));

export const QUICK_TRIPS: QuickTrip[] = PLACES_PAYLOAD.quickTrips;

export const FEATURED_PLACES: Place[] = PLACES_PAYLOAD.featuredPlaceIds
  .map((id) => PLACE_BY_ID.get(id))
  .filter((p): p is Place => Boolean(p));

const STOP_DEDUPE_CELL_DEG = 0.0015; // ~167m cell at Jakarta latitude (-6.2)
const STATION_NEAR_DEDUPE_METERS = 200;
const MAX_SEARCH_QUERY_CHARS = 128;
const MAX_LAYER1_QUERY_TOKENS = 12;
const DEFAULT_SEARCH_LIMIT = 10;
const DIST1_AUTHORITY_BOOST = 6;
const KIOSK_POI_PENALTY = 25;

/** Station qualifier tokens used to detect near-duplicate station/halte variants. */
const STATION_INDICATOR_TOKENS: ReadonlySet<string> = new Set([
  'stasiun',
  'st',
  'halte',
  'transjakarta',
  'ka',
]);

/** Tokens stripped when building a canonical core station key for ~200m deduplication. */
const STATION_STRIP_TOKENS: ReadonlySet<string> = new Set([
  'stasiun',
  'st',
  'ka',
  'halte',
  'transjakarta',
  'plaza',
  'jakarta',
]);

/** Retail/kiosk/facility POI keywords de-ranked on non-kiosk queries so real stations win. */
const KIOSK_POI_TOKENS: ReadonlySet<string> = new Set([
  'lawson',
  'indomaret',
  'alfamart',
  'alfamidi',
  'familymart',
  'kfc',
  'mcd',
  'mcdonalds',
  'burger',
  'starbucks',
  'subway',
  'hokben',
  'solaria',
  'mixue',
  'chatime',
  'atm',
  'musala',
  'mushola',
  'musholla',
  'mushalla',
  'toilet',
  'wc',
  'warung',
  'kios',
  'kiosk',
  'konter',
  'minimarket',
  'apotek',
  'laundry',
  'parkir',
  'parking',
  'loket',
]);

const ENGLISH_DISTRICT_BY_KOTA: Readonly<Record<JakartaRegionId, string>> = {
  pusat: 'Central Jakarta',
  selatan: 'South Jakarta',
  barat: 'West Jakarta',
  timur: 'East Jakarta',
  utara: 'North Jakarta',
};

const ID_DISTRICT_BY_EN: Readonly<Record<string, string>> = {
  'central jakarta': 'Jakarta Pusat',
  'south jakarta': 'Jakarta Selatan',
  'west jakarta': 'Jakarta Barat',
  'east jakarta': 'Jakarta Timur',
  'north jakarta': 'Jakarta Utara',
};

const EN_DISTRICT_BY_ID: Readonly<Record<string, string>> = {
  'jakarta pusat': 'Central Jakarta',
  'jakarta selatan': 'South Jakarta',
  'jakarta barat': 'West Jakarta',
  'jakarta timur': 'East Jakarta',
  'jakarta utara': 'North Jakarta',
};

const DISTRICT_TOKEN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'central jakarta': ['central', 'jakarta', 'pusat', 'jakpus'],
  'south jakarta': ['south', 'jakarta', 'selatan', 'jaksel'],
  'west jakarta': ['west', 'jakarta', 'barat', 'jakbar'],
  'east jakarta': ['east', 'jakarta', 'timur', 'jaktim'],
  'north jakarta': ['north', 'jakarta', 'utara', 'jakut'],
  'jakarta pusat': ['central', 'jakarta', 'pusat', 'jakpus'],
  'jakarta selatan': ['south', 'jakarta', 'selatan', 'jaksel'],
  'jakarta barat': ['west', 'jakarta', 'barat', 'jakbar'],
  'jakarta timur': ['east', 'jakarta', 'timur', 'jaktim'],
  'jakarta utara': ['north', 'jakarta', 'utara', 'jakut'],
};

/**
 * Display-only expansion of Indonesian stop abbreviation `Sbr.` / `Sbr`
 * (`en` -> `Across`, `id` -> `Seberang`). Canonical `data/transit_network.json`,
 * endpoint labels, IDs, and routing logic remain untouched.
 */
export function formatPlaceDisplayName(name: string, lang: string): string {
  if (!name) return name;
  const word = lang.toLowerCase().startsWith('id') ? 'Seberang' : 'Across';
  return name.replace(/(^|[\s([\-/])sbr\.?(?=\s|$)/gi, `$1${word}`);
}

/** Localize Jakarta kota district labels cleanly between `en` and `id`. */
export function formatDistrictLabel(district: string, lang: string): string {
  const key = district.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!key) return district;
  if (lang.toLowerCase().startsWith('id')) {
    return ID_DISTRICT_BY_EN[key] ?? district;
  }
  return EN_DISTRICT_BY_ID[key] ?? district;
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cmpAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonicalize normalized Jakarta transit tokens left-to-right into a shared form
 * matching `backend/src/places.rs` identically. `allowTj` expands `tj` -> `tanjung`
 * on place names and queries while keeping transit route aliases (`TJ`, `TJ 1`) intact.
 */
function canonicalizeTokens(tokens: readonly string[], allowTj: boolean): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const next = tokens[i + 1];

    if (tok === 'rumah' && next === 'sakit') {
      const t2 = tokens[i + 2];
      const t3 = tokens[i + 3];
      if (t2 === 'umum' && (t3 === 'daerah' || t3 === 'pusat')) {
        out.push('rumah', 'sakit');
        i += 4;
        continue;
      }
      if (t2 === 'umum') {
        out.push('rumah', 'sakit');
        i += 3;
        continue;
      }
      out.push('rumah', 'sakit');
      i += 2;
      continue;
    }

    if (tok === 'jakarta' && next) {
      if (next === 'selatan') {
        out.push('south', 'jakarta');
        i += 2;
        continue;
      }
      if (next === 'pusat') {
        out.push('central', 'jakarta');
        i += 2;
        continue;
      }
      if (next === 'barat') {
        out.push('west', 'jakarta');
        i += 2;
        continue;
      }
      if (next === 'timur') {
        out.push('east', 'jakarta');
        i += 2;
        continue;
      }
      if (next === 'utara') {
        out.push('north', 'jakarta');
        i += 2;
        continue;
      }
    }

    switch (tok) {
      case 'sbr':
      case 'seberang':
      case 'across':
        out.push('seberang');
        break;
      case 'jln':
      case 'jl':
      case 'jalan':
        out.push('jalan');
        break;
      case 'gg':
      case 'gang':
        out.push('gang');
        break;
      case 'ps':
      case 'pasar':
        out.push('pasar');
        break;
      case 'st':
      case 'stasiun':
        out.push('stasiun');
        break;
      case 'rsup':
      case 'rsud':
      case 'rsu':
      case 'rs':
        out.push('rumah', 'sakit');
        break;
      case 'sman':
        out.push('sma', 'negeri');
        break;
      case 'smpn':
        out.push('smp', 'negeri');
        break;
      case 'smkn':
        out.push('smk', 'negeri');
        break;
      case 'sdn':
        out.push('sd', 'negeri');
        break;
      case 'term':
      case 'terminal':
        out.push('terminal');
        break;
      case 'perum':
      case 'perumahan':
        out.push('perumahan');
        break;
      case 'kb':
      case 'kebon':
        out.push('kebon');
        break;
      case 'kp':
      case 'kampung':
        out.push('kampung');
        break;
      case 'tj':
        out.push(allowTj ? 'tanjung' : 'tj');
        break;
      case 'jaksel':
        out.push('south', 'jakarta');
        break;
      case 'jakpus':
        out.push('central', 'jakarta');
        break;
      case 'jakbar':
        out.push('west', 'jakarta');
        break;
      case 'jaktim':
        out.push('east', 'jakarta');
        break;
      case 'jakut':
        out.push('north', 'jakarta');
        break;
      default:
        out.push(tok);
        break;
    }
    i += 1;
  }
  return out;
}

function stopPriority(stop: Stop): number {
  let base = 15;
  if (stop.mode === 'mrt') base = 60;
  else if (stop.mode === 'lrt') base = 55;
  else if (stop.mode === 'krl') base = 50;
  else if (stop.mode === 'tj') {
    const hasBrt = stop.lineIds.some((lid) => LINE_BY_ID.get(lid)?.tier === 'brt');
    const hasCross = stop.lineIds.some((lid) => LINE_BY_ID.get(lid)?.tier === 'cross');
    base = hasBrt ? 40 : hasCross ? 35 : 25;
  } else if (stop.mode === 'mikrotrans') {
    base = 15;
  }
  return stop.isInterchange ? base + 3 : base;
}

function modeAliasToken(mode: Stop['mode']): string | null {
  switch (mode) {
    case 'mrt':
      return 'MRT';
    case 'lrt':
      return 'LRT';
    case 'krl':
      return 'KRL';
    case 'tj':
      return 'TJ';
    case 'mikrotrans':
      return 'JAK';
    default:
      return null;
  }
}

function buildStopAliases(stop: Stop): string[] {
  const aliases: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (val: string) => {
    const key = normalize(val);
    if (!key || seen.has(key)) return;
    seen.add(key);
    aliases.push(val);
  };

  for (const lid of stop.lineIds) {
    const line = LINE_BY_ID.get(lid);
    if (line?.code) pushUnique(line.code);
  }
  const token = modeAliasToken(stop.mode);
  if (token) pushUnique(token);
  return aliases;
}

interface SearchEntry {
  place: Place;
  isCurated: boolean;
  priority: number;
  lowerName: string;
  normName: string;
  canonName: string;
  normDistrict: string;
  canonDistrict: string;
  normAliases: string[];
  canonAliases: string[];
  stationCore: string | null;
  hasKioskToken: boolean;
  nameTokens: string[];
  haystackTokens: string[];
}

/**
 * Canonical core station name for ~200m near-duplicate station/halte deduplication.
 * Returns null unless the normalized name contains a station qualifier token so malls
 * like `Plaza Indonesia` or `Plaza Senayan` are never collapsed.
 */
function stationCoreKey(normName: string): string | null {
  const tokens = normName.split(' ').filter(Boolean);
  if (!tokens.some((t) => STATION_INDICATOR_TOKENS.has(t))) return null;
  const coreParts = tokens.filter((t) => !STATION_STRIP_TOKENS.has(t));
  if (coreParts.length === 0) return null;
  return coreParts.join(' ');
}

function isNearDuplicateStation(
  entry: SearchEntry,
  seenStationCores: Map<string, [number, number][]>,
): boolean {
  const core = entry.stationCore;
  if (!core) return false;
  const coords = seenStationCores.get(core);
  if (coords) {
    if (coords.some((c) => haversineMeters(c, entry.place.coord) <= STATION_NEAR_DEDUPE_METERS)) {
      return true;
    }
    coords.push(entry.place.coord);
  } else {
    seenStationCores.set(core, [entry.place.coord]);
  }
  return false;
}

function containsKioskToken(normText: string): boolean {
  const tokens = normText.split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    if (KIOSK_POI_TOKENS.has(tokens[i])) return true;
    if (tokens[i] === 'circle' && tokens[i + 1] === 'k') return true;
  }
  return false;
}

/**
 * For 1-2 char queries (`gg`, `ps`, `st`, `rs`, `jl`), require exact token or word-prefix
 * matching so inner substrings (`gg` inside `anggrek`/`manggarai`) never false-match.
 */
function containsMatch(text: string, q: string): boolean {
  if (q.length <= 2) {
    return text.split(' ').some((tok) => tok.startsWith(q));
  }
  return text.includes(q);
}

function isBoostedAuthority(entry: SearchEntry): boolean {
  return (
    entry.isCurated ||
    entry.place.category === 'kecamatan' ||
    (entry.place.category === 'station' && entry.priority >= 50)
  );
}

function pushUniqueTokens(target: string[], seen: Set<string>, tokens: readonly string[]): void {
  for (const tok of tokens) {
    if (!tok || seen.has(tok)) continue;
    seen.add(tok);
    target.push(tok);
  }
}

function buildSearchEntry(place: Place, isCurated: boolean, priority: number): SearchEntry {
  const normName = normalize(place.name);
  const nameTokens = normName ? normName.split(' ') : [];
  const canonNameTokens = canonicalizeTokens(nameTokens, true);
  const canonName = canonNameTokens.join(' ');

  const normDistrict = normalize(place.district);
  const districtTokens = normDistrict ? normDistrict.split(' ') : [];
  const canonDistrict = canonicalizeTokens(districtTokens, false).join(' ');

  const normAliases = place.aliases.map(normalize).filter(Boolean);
  const canonAliases: string[] = [];
  const aliasTokens: string[] = [];
  const canonAliasTokens: string[] = [];

  for (const alias of normAliases) {
    const parts = alias.split(' ');
    const canonParts = canonicalizeTokens(parts, false);
    canonAliases.push(canonParts.join(' '));
    aliasTokens.push(...parts);
    canonAliasTokens.push(...canonParts);
  }

  const nameTokensOnly: string[] = [];
  const seenNameTokens = new Set<string>();
  pushUniqueTokens(nameTokensOnly, seenNameTokens, nameTokens);
  pushUniqueTokens(nameTokensOnly, seenNameTokens, canonNameTokens);

  const haystackTokens: string[] = [];
  const seenTokens = new Set<string>();
  pushUniqueTokens(haystackTokens, seenTokens, nameTokensOnly);
  pushUniqueTokens(haystackTokens, seenTokens, aliasTokens);
  pushUniqueTokens(haystackTokens, seenTokens, canonAliasTokens);
  pushUniqueTokens(haystackTokens, seenTokens, districtTokens);

  const extraDistrictTokens = DISTRICT_TOKEN_ALIASES[normDistrict];
  if (extraDistrictTokens) {
    pushUniqueTokens(haystackTokens, seenTokens, extraDistrictTokens);
  }

  return {
    place,
    isCurated,
    priority,
    lowerName: place.name.toLowerCase(),
    normName,
    canonName,
    normDistrict,
    canonDistrict,
    normAliases,
    canonAliases,
    stationCore: stationCoreKey(normName),
    hasKioskToken: containsKioskToken(normName),
    nameTokens: nameTokensOnly,
    haystackTokens,
  };
}

function buildSearchIndex(): SearchEntry[] {
  const entries: SearchEntry[] = PLACES.map((place) => buildSearchEntry(place, true, 100));

  // Index all 42 mainland Core DKI Jakarta kecamatan (excluding Kepulauan Seribu islands).
  // Keep EN/ID/short kota tokens strictly out of `aliases` so district queries stay ordered
  // behind curated malls/landmarks (`38+15` vs `38`).
  for (const kec of MAINLAND_KECAMATAN) {
    if (kec.kota === 'kepulauan_seribu') continue;
    const aliases = [`Kecamatan ${kec.name}`, ...(kec.aliases ?? [])];
    const place: Place = {
      id: `kec-${kec.id}`,
      name: kec.name,
      aliases,
      category: 'kecamatan',
      district: ENGLISH_DISTRICT_BY_KOTA[kec.kota],
      coord: [kec.lng, kec.lat],
    };
    entries.push(buildSearchEntry(place, false, 82));
  }

  // Deduplicate stops by normalized name + ~167m grid cell, keeping highest-priority stop
  const bestByCluster = new Map<string, { stop: Stop; priority: number }>();
  for (const stop of STOPS) {
    const nn = normalize(stop.name);
    if (!nn) continue;
    const cx = Math.floor(stop.coord[0] / STOP_DEDUPE_CELL_DEG);
    const cy = Math.floor(stop.coord[1] / STOP_DEDUPE_CELL_DEG);
    const key = `${nn}|${cx}|${cy}`;
    const priority = stopPriority(stop);
    const prev = bestByCluster.get(key);
    if (
      !prev ||
      priority > prev.priority ||
      (priority === prev.priority && cmpAscii(stop.id, prev.stop.id) < 0)
    ) {
      bestByCluster.set(key, { stop, priority });
    }
  }

  const clustered = Array.from(bestByCluster.entries())
    .map(([key, val]) => ({
      stop: val.stop,
      priority: val.priority,
      core: stationCoreKey(key.split('|')[0]),
    }))
    .sort((a, b) => b.priority - a.priority || cmpAscii(a.stop.id, b.stop.id));

  // Collapse near-duplicate station/halte variants sharing a normalized core within ~200m
  // (e.g. `Plaza St. Manggarai` & `St. Manggarai` collapse to `Stasiun Manggarai`).
  const keptStationCores = new Map<string, [number, number][]>();
  for (const { stop, priority, core } of clustered) {
    if (core) {
      const coords = keptStationCores.get(core);
      if (coords) {
        if (coords.some((c) => haversineMeters(c, stop.coord) <= STATION_NEAR_DEDUPE_METERS)) {
          continue;
        }
        coords.push(stop.coord);
      } else {
        keptStationCores.set(core, [stop.coord]);
      }
    }
    const place: Place = {
      id: `stop-${stop.id}`,
      name: stop.name,
      aliases: buildStopAliases(stop),
      category: 'station',
      district: stop.district,
      coord: stop.coord,
    };
    entries.push(buildSearchEntry(place, false, priority));
  }

  return entries;
}

const SEARCH_INDEX: SearchEntry[] = buildSearchIndex();

/**
 * Bounded Damerau-Levenshtein (Optimal String Alignment) edit distance for mild
 * Jakarta typo tolerance (adjacent transpositions count as 1 edit, early-exit).
 */
function damerauLevenshtein(a: string, b: string, maxEdits: number): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxEdits) return maxEdits + 1;

  let prevPrev: number[] = [];
  let prev: number[] = Array.from({ length: n + 1 }, (_, i) => i);

  for (let i = 1; i <= m; i++) {
    const curr = new Array<number>(n + 1);
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);

    for (let j = 1; j <= n; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);

      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        const trans = prevPrev[j - 2] + 1;
        if (trans < val) val = trans;
      }

      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxEdits) return maxEdits + 1;
    prevPrev = prev;
    prev = curr;
  }

  return prev[n];
}

const PURE_CANON_DISTRICTS: ReadonlySet<string> = new Set([
  'central jakarta',
  'south jakarta',
  'west jakarta',
  'east jakarta',
  'north jakarta',
]);

function scoreVariant(
  entry: SearchEntry,
  q: string,
  qTokens: readonly string[],
  name: string,
  aliases: readonly string[],
  district: string,
  nameTokens: readonly string[],
  haystackTokens: readonly string[],
  canonPenalty: number,
  allowMultiTokenFallback: boolean,
): number {
  if (!q) return 0;

  if (aliases.includes(q)) return 100 - canonPenalty;
  if (name === q) return 99 - canonPenalty;
  if (name.startsWith(q)) return 90 - canonPenalty;
  if (aliases.some((a) => a.startsWith(q))) return 85 - canonPenalty;
  if (containsMatch(name, q)) return 75 - canonPenalty;
  if (aliases.some((a) => containsMatch(a, q))) return 70 - canonPenalty;
  if (containsMatch(district, q)) return 38 - canonPenalty;
  if (!allowMultiTokenFallback) return 0;

  let matched = 0;
  let tokenBonus = 0;
  let hadDist1NameFuzzy = false;

  for (const qt of qTokens) {
    if (nameTokens.some((nt) => nt.startsWith(qt))) {
      matched += 1;
      tokenBonus += 18;
      continue;
    }
    if (haystackTokens.some((ht) => ht.startsWith(qt))) {
      matched += 1;
      tokenBonus += 10;
      continue;
    }
    if (qt.length >= 4) {
      const maxEdits = qt.length >= 6 ? 2 : 1;
      let bestNameDist = maxEdits + 1;
      for (const nt of nameTokens) {
        if (nt.length < 3 || Math.abs(qt.length - nt.length) > maxEdits) continue;
        const d = damerauLevenshtein(qt, nt, maxEdits);
        if (d < bestNameDist) bestNameDist = d;
      }
      if (bestNameDist <= maxEdits) {
        matched += 1;
        if (bestNameDist <= 1) {
          tokenBonus += 16;
          hadDist1NameFuzzy = true;
        } else {
          tokenBonus += 12;
        }
        continue;
      }

      let bestHayDist = maxEdits + 1;
      for (const ht of haystackTokens) {
        if (ht.length < 3 || Math.abs(qt.length - ht.length) > maxEdits) continue;
        const d = damerauLevenshtein(qt, ht, maxEdits);
        if (d < bestHayDist) bestHayDist = d;
      }
      if (bestHayDist <= maxEdits) {
        matched += 1;
        tokenBonus += bestHayDist <= 1 ? 8 : 6;
      }
    }
  }

  if (matched === qTokens.length && matched > 0) {
    // Ratio scaling keeps synonym-expanded queries (e.g. `sman` -> `sma negeri`) monotonic
    // and strictly below exact/substring name matches (`<= 75`), matching `backend/src/places.rs`.
    const scaled = Math.floor((tokenBonus * 2) / qTokens.length);
    const startsBonus = qTokens.length > 0 && name.startsWith(qTokens[0]) ? 4 : 0;
    const authorityBoost =
      hadDist1NameFuzzy && isBoostedAuthority(entry) ? DIST1_AUTHORITY_BOOST : 0;
    return Math.max(0, 35 + scaled + startsBonus + authorityBoost - canonPenalty);
  }
  if (matched > 0) {
    return Math.max(1, Math.floor((tokenBonus * 2) / qTokens.length) - canonPenalty);
  }
  return 0;
}

function scoreEntry(
  entry: SearchEntry,
  q: string,
  qTokens: readonly string[],
  canonQ: string,
  canonQTokens: readonly string[],
  isPureDistrict: boolean,
  queryHasKioskToken: boolean,
): number {
  const allowMultiToken = !isPureDistrict;
  const rawScore = scoreVariant(
    entry,
    q,
    qTokens,
    entry.normName,
    entry.normAliases,
    entry.normDistrict,
    entry.nameTokens,
    entry.haystackTokens,
    0,
    allowMultiToken,
  );
  const canonScore = scoreVariant(
    entry,
    canonQ,
    canonQTokens,
    entry.canonName,
    entry.canonAliases,
    entry.canonDistrict,
    entry.nameTokens,
    entry.haystackTokens,
    1,
    allowMultiToken,
  );
  const base = Math.max(rawScore, canonScore);
  if (base === 0) return 0;
  const score = base + (entry.isCurated ? 15 : 0);
  if (
    !entry.isCurated &&
    entry.place.category === 'poi' &&
    entry.hasKioskToken &&
    !queryHasKioskToken
  ) {
    return Math.max(1, score - KIOSK_POI_PENALTY);
  }
  return score;
}

/**
 * Search curated Core DKI Jakarta places, all 42 mainland kecamatan, AND all
 * deduplicated transit stops/halte/stations with bidirectional Indonesian synonym
 * expansion and Damerau-Levenshtein typo tolerance.
 */
export function searchPlaces(query: string, limit = DEFAULT_SEARCH_LIMIT): Place[] {
  const clampedLimit = Math.max(1, limit);
  const trimmed = query.trim();
  if (!trimmed) return FEATURED_PLACES.slice(0, clampedLimit);

  const capped = Array.from(trimmed).slice(0, MAX_SEARCH_QUERY_CHARS).join('');
  const q = normalize(capped);
  if (!q) return FEATURED_PLACES.slice(0, clampedLimit);
  const qTokens = q.split(' ').filter(Boolean).slice(0, MAX_LAYER1_QUERY_TOKENS);
  const canonQTokens = canonicalizeTokens(qTokens, true).slice(0, MAX_LAYER1_QUERY_TOKENS);
  const canonQ = canonQTokens.join(' ');
  const isPureDistrict = PURE_CANON_DISTRICTS.has(canonQ);
  const queryHasKioskToken = containsKioskToken(q);

  const scored: { entry: SearchEntry; score: number }[] = [];
  for (let i = 0; i < SEARCH_INDEX.length; i++) {
    const entry = SEARCH_INDEX[i];
    const score = scoreEntry(
      entry,
      q,
      qTokens,
      canonQ,
      canonQTokens,
      isPureDistrict,
      queryHasKioskToken,
    );
    if (score > 0) scored.push({ entry, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.entry.priority - a.entry.priority ||
      cmpAscii(a.entry.lowerName, b.entry.lowerName) ||
      cmpAscii(a.entry.place.name, b.entry.place.name) ||
      cmpAscii(a.entry.place.id, b.entry.place.id),
  );

  // Deduplicate exact normalized display names & ~200m station-core variants in final output
  const results: Place[] = [];
  const seenNames = new Set<string>();
  const seenStationCores = new Map<string, [number, number][]>();
  for (let i = 0; i < scored.length; i++) {
    const entry = scored[i].entry;
    if (seenNames.has(entry.normName)) continue;
    if (isNearDuplicateStation(entry, seenStationCores)) continue;
    seenNames.add(entry.normName);
    results.push(entry.place);
    if (results.length >= clampedLimit) break;
  }

  return results;
}
