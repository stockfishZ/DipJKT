import rawPlaces from '../../data/places.json';
import type { Place, PlacesPayload, QuickTrip, Stop } from '../types';
import { LINE_BY_ID, STOPS } from './transitNetwork';

export type { QuickTrip };

/**
 * Single-source-of-truth curated Core DKI Jakarta places loaded from `data/places.json`,
 * augmented at module load with all deduplicated real transit stops/halte/stations from
 * `STOPS` (`data/transit_network.json`).
 */
export const PLACES_PAYLOAD = rawPlaces as PlacesPayload;

export const PLACES: Place[] = PLACES_PAYLOAD.places;

const PLACE_BY_ID = new Map(PLACES.map((p) => [p.id, p]));

export const QUICK_TRIPS: QuickTrip[] = PLACES_PAYLOAD.quickTrips;

export const FEATURED_PLACES: Place[] = PLACES_PAYLOAD.featuredPlaceIds
  .map((id) => PLACE_BY_ID.get(id))
  .filter((p): p is Place => Boolean(p));

const STOP_DEDUPE_CELL_DEG = 0.0015; // ~167m cell at Jakarta latitude (-6.2)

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
  normDistrict: string;
  normAliases: string[];
  haystackTokens: string[];
}

function buildSearchEntry(place: Place, isCurated: boolean, priority: number): SearchEntry {
  const normName = normalize(place.name);
  const normDistrict = normalize(place.district);
  const normAliases = place.aliases.map(normalize).filter(Boolean);
  const haystackTokens = [
    ...normName.split(' ').filter(Boolean),
    ...normAliases.flatMap((a) => a.split(' ').filter(Boolean)),
  ];
  return {
    place,
    isCurated,
    priority,
    lowerName: place.name.toLowerCase(),
    normName,
    normDistrict,
    normAliases,
    haystackTokens,
  };
}

function buildSearchIndex(): SearchEntry[] {
  const entries: SearchEntry[] = PLACES.map((place) => buildSearchEntry(place, true, 100));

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

  for (const { stop, priority } of bestByCluster.values()) {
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

/** Bounded Levenshtein edit distance for mild Jakarta typo tolerance (early-exit). */
function editDistance(a: string, b: string, maxEdits: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxEdits) return maxEdits + 1;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    let rowMin = dp[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      dp[j] = val;
      if (val < rowMin) rowMin = val;
      prev = temp;
    }
    if (rowMin > maxEdits) return maxEdits + 1;
  }
  return dp[b.length];
}

function scoreEntry(entry: SearchEntry, q: string, qTokens: string[]): number {
  let base = 0;

  if (entry.normAliases.includes(q)) base = 100;
  else if (entry.normName === q) base = 99;
  else if (entry.normName.startsWith(q)) base = 90;
  else if (entry.normAliases.some((a) => a.startsWith(q))) base = 85;
  else if (entry.normName.includes(q)) base = 75;
  else if (entry.normAliases.some((a) => a.includes(q))) base = 70;
  else if (entry.normDistrict.includes(q)) base = 38;
  else {
    let matched = 0;
    let tokenBonus = 0;

    for (const qt of qTokens) {
      if (entry.haystackTokens.some((ht) => ht.startsWith(qt))) {
        matched++;
        tokenBonus += 18;
        continue;
      }
      if (qt.length >= 4) {
        const maxEdits = qt.length >= 6 ? 2 : 1;
        if (
          entry.haystackTokens.some(
            (ht) =>
              ht.length >= 3 &&
              Math.abs(qt.length - ht.length) <= maxEdits &&
              editDistance(qt, ht, maxEdits) <= maxEdits,
          )
        ) {
          matched++;
          tokenBonus += 10;
        }
      }
    }

    if (matched === qTokens.length && matched > 0) base = 35 + tokenBonus;
    else if (matched > 0) base = tokenBonus;
  }

  if (base === 0) return 0;
  return base + (entry.isCurated ? 15 : 0);
}

/**
 * Search curated Core DKI Jakarta places AND all deduplicated transit stops/halte/stations
 * with alias & light typo matching. Returns popular hubs when query is empty.
 */
export function searchPlaces(query: string, limit = 8): Place[] {
  const trimmed = query.trim();
  if (!trimmed) return FEATURED_PLACES.slice(0, limit);

  const q = normalize(trimmed);
  if (!q) return FEATURED_PLACES.slice(0, limit);
  const qTokens = q.split(' ').filter(Boolean);

  const scored: { entry: SearchEntry; score: number }[] = [];
  for (let i = 0; i < SEARCH_INDEX.length; i++) {
    const entry = SEARCH_INDEX[i];
    const score = scoreEntry(entry, q, qTokens);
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

  // Deduplicate exact normalized display names in final output (highest-ranked entry wins)
  const results: Place[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < scored.length; i++) {
    const entry = scored[i].entry;
    if (seenNames.has(entry.normName)) continue;
    seenNames.add(entry.normName);
    results.push(entry.place);
    if (results.length >= limit) break;
  }

  return results;
}
