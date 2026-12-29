import rawDipml from '../../data/dipml_traffic.json';

export type DipmlZone = 'center' | 'metro';
export type DipmlProfile = 'office' | 'balanced' | 'hangout';
export type DipmlConfidence =
  | 'road_data'
  | 'partial_road'
  | 'area_estimate'
  | 'rail_immune';

export type DipmlPeriodId =
  | 'night'
  | 'morning_peak'
  | 'morning_offpeak'
  | 'lunch_hours'
  | 'afternoon_offpeak'
  | 'evening_peak'
  | 'evening_offpeak'
  | 'late_night';

export interface DipmlSource {
  id: string;
  name: string;
  note: string;
  url: string;
}

export interface DipmlPeriod {
  id: DipmlPeriodId;
  label: string;
  startHour: number;
  endHour: number;
}

export interface DipmlZoneCurve {
  /** Dimensionless 7x24 multipliers (Mon=0..Sun=6, hour=0..23); each period averages 1.0 across Mon–Sun. */
  dayHourMultiplier: number[][];
  /** Normalized zone baseline delay factors (1.00–2.20) for unmatched road km / fallback cells. */
  baselineDelayFactor: number[][];
}

export interface DipmlLineProfile {
  zone: DipmlZone;
  profile: DipmlProfile;
  coveragePct50m: number;
  coveragePct100m: number;
  confidence: DipmlConfidence;
  /** Length-weighted road delay factor (free_flow / speed, clamped 1.0–2.8) for each of the 8 periods. */
  delayFactorByPeriod: number[];
  /** Length-weighted HERE jam factor mean (0–10) for each of the 8 periods. */
  jfMeanByPeriod: number[];
  sampleSegments: number;
  isGanjilGenap: boolean;
  isCfdCorridor: boolean;
  topRoads: string[];
}

export interface DipmlGridCell {
  /** Mean delay factor (1.0–2.8) across the 8 periods. */
  d: number[];
  /** Mean jam factor (0–10) across the 8 periods. */
  j: number[];
  /** Zone code: 'c' (center) or 'm' (metro). */
  z: 'c' | 'm';
  /** Number of well-sampled Zenodo v2 segments contributing to this cell. */
  n: number;
  /** Whether any official Ganjil-Genap segment passes through this cell. */
  gg: boolean;
  /** Whether the cell center falls inside the Sudirman–Thamrin CFD box. */
  cfd: boolean;
}

export interface DipmlGrid {
  cellSizeDeg: number;
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
  cells: Record<string, DipmlGridCell>;
}

export interface DipmlBoundingBox {
  minLng: number;
  maxLng: number;
  minLat: number;
  maxLat: number;
}

export interface DipmlTrafficDataset {
  version: string;
  generatedAt: string;
  sources: DipmlSource[];
  periods: DipmlPeriod[];
  cityCurve: Record<DipmlZone, DipmlZoneCurve>;
  lines: Record<string, DipmlLineProfile>;
  grid: DipmlGrid;
  ganjilGenapRoads: string[];
  cfdBox: DipmlBoundingBox;
}

/**
 * Single-source-of-truth compact DipML historical traffic dataset loaded from `data/dipml_traffic.json`.
 * Shared identically by the React PWA (offline fallback) and the Rust/Axum backend.
 *
 * Usage contract:
 * - Period index comes from `periods` (`startHour <= hour < endHour`, UTC+7 WIB).
 * - Multiply a line/cell's `delayFactorByPeriod[p]` by `cityCurve[zone].dayHourMultiplier[dow][hour]`
 *   (Mon=0..Sun=6), clamped to `[1.0, 2.8]`, to preserve Zenodo v2's real 7-day corridor average.
 */
export const DIPML_TRAFFIC = rawDipml as DipmlTrafficDataset;
