import rawKecamatan from '../../data/jakarta_kecamatan.json';
import { haversineMeters } from '../engine/geo';
import type { JakartaRegionId } from '../types';

export type KecamatanKota = JakartaRegionId | 'kepulauan_seribu';

export interface KecamatanEntry {
  id: string;
  name: string;
  kota: KecamatanKota;
  kotaLabel: string;
  adm4: string;
  kelurahanName: string;
  lat: number;
  lng: number;
  isIsland: boolean;
  aliases?: string[];
}

export interface JakartaKecamatanDataset {
  version: string;
  source: string;
  verifiedAt: string;
  totalCount: number;
  mainlandCount: number;
  kecamatan: KecamatanEntry[];
}

/** Single-source-of-truth 44 DKI Jakarta kecamatan loaded from `data/jakarta_kecamatan.json`. */
export const JAKARTA_KECAMATAN_DATASET = rawKecamatan as JakartaKecamatanDataset;
export const JAKARTA_KECAMATAN: ReadonlyArray<KecamatanEntry> = JAKARTA_KECAMATAN_DATASET.kecamatan;
export const MAINLAND_KECAMATAN: ReadonlyArray<KecamatanEntry> = JAKARTA_KECAMATAN.filter(
  (entry) => !entry.isIsland,
);

export const KECAMATAN_BY_ID: ReadonlyMap<string, KecamatanEntry> = new Map(
  JAKARTA_KECAMATAN.map((entry) => [entry.id, entry]),
);

const PREFERRED_KOTA_BONUS_M = 250;

export function normalizeKecamatanToken(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toUpperCase();
}

function collapseSpaces(raw: string): string {
  return normalizeKecamatanToken(raw).replace(/\s+/g, '');
}

const ALLOWLIST_EXACT = new Map<string, KecamatanEntry>();
const ALLOWLIST_COMPACT = new Map<string, KecamatanEntry>();

for (const entry of JAKARTA_KECAMATAN) {
  const tokens = [entry.name, ...(entry.aliases ?? [])];
  for (const tok of tokens) {
    const norm = normalizeKecamatanToken(tok);
    if (!ALLOWLIST_EXACT.has(norm)) ALLOWLIST_EXACT.set(norm, entry);
    const compact = collapseSpaces(tok);
    if (!ALLOWLIST_COMPACT.has(compact)) ALLOWLIST_COMPACT.set(compact, entry);
  }
}

/** Return the canonical Core DKI Jakarta kecamatan entry if `raw` matches the 44-entry allowlist, else null. */
export function matchDkiKecamatan(raw: string): KecamatanEntry | null {
  const norm = normalizeKecamatanToken(raw);
  if (!norm) return null;
  const exact = ALLOWLIST_EXACT.get(norm);
  if (exact) return exact;
  return ALLOWLIST_COMPACT.get(collapseSpaces(raw)) ?? null;
}

/** Return canonical uppercase name when `raw` is a verified DKI Jakarta kecamatan, else null. */
export function resolveDkiKecamatanName(raw: string): string | null {
  const entry = matchDkiKecamatan(raw);
  return entry ? entry.name.toUpperCase() : null;
}

/** Filter a list of kecamatan strings strictly to unique Core DKI Jakarta entries (rejects Bogor/Depok/etc.). */
export function filterDkiKecamatanNames(names: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const entry = matchDkiKecamatan(raw);
    if (!entry) continue;
    const upper = entry.name.toUpperCase();
    if (seen.has(upper)) continue;
    seen.add(upper);
    out.push(upper);
  }
  return out;
}

/** Map a curated place district label (e.g. "Central Jakarta", "Jakarta Selatan") to its kota ID. */
export function preferredKotaFromDistrict(district?: string | null): JakartaRegionId | undefined {
  if (!district) return undefined;
  const lower = district.toLowerCase();
  if (lower.includes('central') || lower.includes('pusat')) return 'pusat';
  if (lower.includes('south') || lower.includes('selatan')) return 'selatan';
  if (lower.includes('west') || lower.includes('barat')) return 'barat';
  if (lower.includes('east') || lower.includes('timur')) return 'timur';
  if (lower.includes('north') || lower.includes('utara')) return 'utara';
  return undefined;
}

/**
 * Find the nearest mainland Core DKI Jakarta kecamatan (42 entries, excluding Kepulauan Seribu).
 * Pass `preferredKota` only when an explicit district is known (applies a -250m tie-break).
 */
export function nearestKecamatan(
  lat: number,
  lng: number,
  preferredKota?: JakartaRegionId,
): KecamatanEntry {
  const fallback = KECAMATAN_BY_ID.get('jakpus-kemayoran') ?? MAINLAND_KECAMATAN[0];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return fallback;

  let best = fallback;
  let bestScore = Infinity;

  for (const entry of MAINLAND_KECAMATAN) {
    const dist = haversineMeters([lng, lat], [entry.lng, entry.lat]);
    const bonus = preferredKota && entry.kota === preferredKota ? PREFERRED_KOTA_BONUS_M : 0;
    const score = dist - bonus;
    if (score < bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return best;
}

/** Collect unique mainland kecamatan IDs along origin -> midpoint -> destination (capped at `maxCount`). */
export function collectRouteKecamatanIds(
  origLat: number,
  origLng: number,
  destLat: number,
  destLng: number,
  maxCount = 5,
): string[] {
  const out: string[] = [];
  const push = (lat: number, lng: number) => {
    if (out.length >= maxCount || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const id = nearestKecamatan(lat, lng).id;
    if (!out.includes(id)) out.push(id);
  };
  push(origLat, origLng);
  push((origLat + destLat) / 2, (origLng + destLng) / 2);
  push(destLat, destLng);
  return out;
}

/** Convert a mainland `KecamatanKota` to `JakartaRegionId` (`kepulauan_seribu` falls back to `'pusat'`). */
export function kotaToRegionId(kota: KecamatanKota): JakartaRegionId {
  return kota === 'kepulauan_seribu' ? 'pusat' : kota;
}
