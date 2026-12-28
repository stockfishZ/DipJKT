import rawNetwork from '../../data/transit_network.json';
import type { Stop, TransitLine, TransitNetworkPayload } from '../types';

/**
 * Single-source-of-truth Core DKI Jakarta transit network loaded from `data/transit_network.json`.
 * Shared identically by the React PWA (offline fallback) and the Rust/Axum backend.
 */
export const TRANSIT_NETWORK_PAYLOAD = rawNetwork as TransitNetworkPayload;

export const TRANSIT_LINES: TransitLine[] = TRANSIT_NETWORK_PAYLOAD.lines;
export const STOPS: Stop[] = TRANSIT_NETWORK_PAYLOAD.stops;

export const STOP_BY_ID: ReadonlyMap<string, Stop> = new Map(STOPS.map((s) => [s.id, s]));
export const LINE_BY_ID: ReadonlyMap<string, TransitLine> = new Map(
  TRANSIT_LINES.map((l) => [l.id, l]),
);

/** Known crowded interchange bottleneck stop IDs (used by `avoidCrowds` condition). */
export const CROWDED_HUB_IDS: ReadonlySet<string> = new Set(
  TRANSIT_NETWORK_PAYLOAD.crowdedHubIds,
);
