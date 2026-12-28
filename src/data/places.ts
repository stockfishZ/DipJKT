import rawPlaces from '../../data/places.json';
import type { Place, PlacesPayload, QuickTrip } from '../types';

export type { QuickTrip };

/**
 * Single-source-of-truth curated Core DKI Jakarta places loaded from `data/places.json`.
 * Shared identically by the React PWA (offline fallback) and the Rust/Axum backend.
 */
export const PLACES_PAYLOAD = rawPlaces as PlacesPayload;

export const PLACES: Place[] = PLACES_PAYLOAD.places;

const PLACE_BY_ID = new Map(PLACES.map((p) => [p.id, p]));

export const QUICK_TRIPS: QuickTrip[] = PLACES_PAYLOAD.quickTrips;

export const FEATURED_PLACES: Place[] = PLACES_PAYLOAD.featuredPlaceIds
  .map((id) => PLACE_BY_ID.get(id))
  .filter((p): p is Place => Boolean(p));

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Bounded Levenshtein edit distance for mild Jakarta typo tolerance. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[b.length];
}

function scorePlace(place: Place, rawQuery: string): number {
  const q = normalize(rawQuery);
  if (!q) return 0;

  const name = normalize(place.name);
  const district = normalize(place.district);
  const aliases = place.aliases.map(normalize);

  if (aliases.includes(q)) return 100;
  if (name === q) return 99;
  if (name.startsWith(q)) return 90;
  if (aliases.some((a) => a.startsWith(q))) return 85;
  if (name.includes(q)) return 75;
  if (aliases.some((a) => a.includes(q))) return 70;
  if (district.includes(q)) return 38;

  // Token-level match + gentle typo tolerance
  const qTokens = q.split(' ').filter(Boolean);
  const haystackTokens = [...name.split(' '), ...aliases.flatMap((a) => a.split(' '))];
  let matched = 0;
  let tokenBonus = 0;

  for (const qt of qTokens) {
    if (haystackTokens.some((ht) => ht.startsWith(qt))) {
      matched++;
      tokenBonus += 18;
      continue;
    }
    if (qt.length >= 4) {
      const maxEdits = qt.length >= 6 ? 2 : 1;
      if (haystackTokens.some((ht) => ht.length >= 3 && editDistance(qt, ht) <= maxEdits)) {
        matched++;
        tokenBonus += 10;
      }
    }
  }

  if (matched === qTokens.length && matched > 0) return 35 + tokenBonus;
  if (matched > 0) return tokenBonus;
  return 0;
}

/**
 * Search curated Core DKI Jakarta places with alias & light typo matching.
 * Returns popular hubs when query is empty.
 */
export function searchPlaces(query: string, limit = 8): Place[] {
  const trimmed = query.trim();
  if (!trimmed) return FEATURED_PLACES.slice(0, limit);

  return PLACES.map((place) => ({ place, score: scorePlace(place, trimmed) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.place.name.localeCompare(b.place.name))
    .slice(0, limit)
    .map((entry) => entry.place);
}
