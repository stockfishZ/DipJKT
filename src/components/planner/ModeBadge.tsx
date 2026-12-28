import { useTranslation } from 'react-i18next';
import {
  Bike,
  Bus,
  Car,
  ChevronRight,
  Footprints,
  Repeat,
  TrainFront,
} from 'lucide-react';
import { MODE_COLORS } from '../../engine/geo';
import type { RouteLeg, TransitMode } from '../../types';

/**
 * High-contrast pill background for white label text (WCAG >= 4.5:1).
 * Mikrotrans uses darkened amber #b45309 for text pills while keeping #d97706 accents.
 */
const MODE_PILL_BG: Record<TransitMode, string> = {
  walk: '#525c68',
  mrt: '#00668f',
  lrt: '#c83e37',
  krl: '#c92f33',
  tj: '#0b63b6',
  mikrotrans: '#b45309',
  ojol_moto: '#15803d',
  ojol_car: '#0f766e',
};

export function ModeIcon({
  mode,
  className = 'h-3.5 w-3.5',
}: {
  mode: TransitMode;
  className?: string;
}) {
  switch (mode) {
    case 'walk':
      return <Footprints className={className} aria-hidden="true" />;
    case 'mrt':
    case 'lrt':
    case 'krl':
      return <TrainFront className={className} aria-hidden="true" />;
    case 'tj':
      return <Bus className={className} aria-hidden="true" />;
    case 'mikrotrans':
      return <Repeat className={className} aria-hidden="true" />;
    case 'ojol_moto':
      return <Bike className={className} aria-hidden="true" />;
    case 'ojol_car':
      return <Car className={className} aria-hidden="true" />;
  }
}

export interface ModeBadgeProps {
  mode: TransitMode;
  lineCode?: string;
  compact?: boolean;
  variant?: 'solid' | 'subtle';
  className?: string;
}

export function ModeBadge({
  mode,
  lineCode,
  compact = false,
  variant = 'solid',
  className = '',
}: ModeBadgeProps) {
  const { t } = useTranslation();

  const label =
    lineCode?.trim() ||
    (mode === 'tj'
      ? t('modes.tjShort')
      : mode === 'mikrotrans'
        ? t('modes.mikrotransShort')
        : mode === 'ojol_moto'
          ? t('modes.ojolMotoShort')
          : mode === 'ojol_car'
            ? t('modes.ojolCarShort')
            : t(`modes.${mode}`));

  const accessibleName = lineCode
    ? `${t(`modes.${mode}`)} ${lineCode}`
    : t(`modes.${mode}`);

  if (variant === 'subtle') {
    const dotColor = MODE_COLORS[mode];
    return (
      <span
        title={accessibleName}
        className={`inline-flex items-center gap-1 rounded-[7px] border border-line bg-paper px-1.5 py-0.5 text-[11px] font-semibold leading-tight text-ink ${className}`}
      >
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: dotColor }}
          aria-hidden="true"
        />
        <span className={lineCode ? 'font-mono-code tracking-tight' : ''}>{label}</span>
      </span>
    );
  }

  return (
    <span
      title={accessibleName}
      className={`inline-flex shrink-0 items-center gap-1 rounded-[7px] font-semibold leading-none text-white ${
        compact ? 'px-1.5 py-1 text-[11px]' : 'px-2 py-1 text-[11.5px]'
      } ${className}`}
      style={{ backgroundColor: MODE_PILL_BG[mode] }}
    >
      <ModeIcon mode={mode} className={compact ? 'h-3 w-3 shrink-0' : 'h-3.5 w-3.5 shrink-0'} />
      <span className={lineCode ? 'font-mono-code tracking-tight' : ''}>{label}</span>
    </span>
  );
}

export function RouteModeSequence({
  legs,
  compact = true,
}: {
  legs: RouteLeg[];
  compact?: boolean;
}) {
  // Collapse consecutive micro-walks shorter than 40m when non-walk legs exist
  const displayLegs = legs.filter((leg, idx) => {
    if (leg.mode !== 'walk') return true;
    if (legs.length === 1) return true;
    if (leg.distanceMeters >= 80) return true;
    return idx === 0 || idx === legs.length - 1 ? leg.distanceMeters >= 45 : false;
  });

  const shown = displayLegs.length > 0 ? displayLegs : legs;

  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((leg, index) => (
        <span key={leg.id} className="inline-flex items-center gap-1">
          {index > 0 && (
            <ChevronRight
              className="h-3 w-3 shrink-0 text-muted/75"
              aria-hidden="true"
            />
          )}
          <ModeBadge
            mode={leg.mode}
            lineCode={leg.mode === 'walk' || leg.mode === 'ojol_moto' || leg.mode === 'ojol_car' ? undefined : leg.lineCode}
            compact={compact}
          />
        </span>
      ))}
    </div>
  );
}
