import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { MODE_COLORS } from '../../engine/geo';
import type { RouteLeg, TransitMode } from '../../types';

/**
 * Mode tile fill hues matching the map legend (WCAG >= 4.5:1 against #f3f1ec glyphs).
 * LRT uses violet #7c3aed (~5.1:1 on #f3f1ec) to separate cleanly from KRL crimson;
 * Mikrotrans uses darkened amber #b45309 for small tiles while preserving #d97706 map accents.
 */
const MODE_TILE_BG: Record<TransitMode, string> = {
  walk: '#525c68',
  mrt: '#1d2530',
  lrt: '#7c3aed',
  krl: '#c92f33',
  tj: '#0b63b6',
  mikrotrans: '#b45309',
  ojol_moto: '#15803d',
  ojol_car: '#0f766e',
};

/**
 * Bespoke solid-cutout 24x24 silhouettes unified in right-facing side profile
 * (echoing DipJKT's squircle brand mark and left-to-right route flow).
 */
export function ModeIcon({
  mode,
  className = 'h-[15px] w-[15px]',
}: {
  mode: TransitMode;
  className?: string;
}) {
  switch (mode) {
    case 'ojol_moto':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path d="M13.6 5.2a1 1 0 0 1 1-1h2.4a1 1 0 1 1 0 2h-.8l1.2 4.1c1.7.4 3 1.9 3.1 3.7l.1.8h-1.8a3.1 3.1 0 0 0-5.7-1.2l-2 1.2H8.4a3.2 3.2 0 0 0-2.9-1.7l-1.4.2 1.1-4a1.6 1.6 0 0 1 1.6-1.2h3.4c.5 0 1 .3 1.3.7l.9 1.6h2.1l-1.1-4.2h-.1a1 1 0 0 1 .3-1Z" />
          <rect x="4" y="6.7" width="4.6" height="1.7" rx="0.85" />
          <circle cx="5.6" cy="16.9" r="2.7" />
          <circle cx="18.1" cy="16.9" r="2.7" />
        </svg>
      );
    case 'ojol_car':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M4.2 10.6 6.7 6.8A2.8 2.8 0 0 1 9 5.6h5.1c1 0 2 .5 2.6 1.3l2.1 2.9 1.8.6a2.3 2.3 0 0 1 1.6 2.2v2.9a1.4 1.4 0 0 1-1.4 1.4h-.8a3 3 0 0 0-5.6 0H9.6a3 3 0 0 0-5.6 0h-.8a1.4 1.4 0 0 1-1.4-1.4v-2.8a2.5 2.5 0 0 1 2.4-2.1Zm3.6-3.3a.9.9 0 0 0-.7.4l-1.4 2.1H11V7.3H7.8Zm4.8 0v2.5h4.3l-1.6-2.1a.9.9 0 0 0-.7-.4h-2Z"
          />
          <circle cx="6.8" cy="16.9" r="2.3" />
          <circle cx="17.2" cy="16.9" r="2.3" />
        </svg>
      );
    case 'mrt':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M1.5 7.2h10.8c2.6 0 4.9 1 6.7 2.8l2.5 2.6c1 1 1 2.6-.1 3.6a3.4 3.4 0 0 1-2.4.9H1.5V7.2Zm2.3 2.5a.8.8 0 0 0-.8.8v2.2a.8.8 0 0 0 .8.8h3.9a.8.8 0 0 0 .8-.8v-2.2a.8.8 0 0 0-.8-.8H3.8Zm6.3 0a.8.8 0 0 0-.8.8v2.2a.8.8 0 0 0 .8.8h5.7a.8.8 0 0 0 .7-1.2l-1.6-2.2a.9.9 0 0 0-.7-.4h-4.1Z"
          />
          <rect x="1.5" y="18.6" width="21" height="1.7" rx="0.85" />
        </svg>
      );
    case 'lrt':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M2 6.8h14.6a2.4 2.4 0 0 1 2 .9l3.1 4.1c.6.8.7 1.9.3 2.9a2.1 2.1 0 0 1-2 1.3H2V6.8Zm2 2.4a.7.7 0 0 0-.7.7v2.4a.7.7 0 0 0 .7.7h3.4a.7.7 0 0 0 .7-.7V9.9a.7.7 0 0 0-.7-.7H4Zm5.6 0a.7.7 0 0 0-.7.7v2.4a.7.7 0 0 0 .7.7h3.4a.7.7 0 0 0 .7-.7V9.9a.7.7 0 0 0-.7-.7H9.6Zm5.6 0v3.8h3.7l-1.8-2.8a2 2 0 0 0-1.6-1h-.3Z"
          />
          <rect x="1.5" y="17.8" width="21" height="1.9" rx="0.95" />
          <rect x="6" y="19.5" width="2.6" height="2" rx="0.5" />
          <rect x="15.4" y="19.5" width="2.6" height="2" rx="0.5" />
        </svg>
      );
    case 'krl':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path d="M5.4 3h5.2a.8.8 0 1 1 0 1.6H9.3l1.7 2H9.1L7.8 5.1 6.5 6.6H4.6l1.7-2H5.4a.8.8 0 1 1 0-1.6Z" />
          <path
            fillRule="evenodd"
            d="M2 7h15.2a2.6 2.6 0 0 1 2.4 1.6l1.9 4.5a3.2 3.2 0 0 1 .2 1.2v1.2a1.6 1.6 0 0 1-1.6 1.6H2V7Zm1.9 2.4a.65.65 0 0 0-.65.65v2.6a.65.65 0 0 0 .65.65h3.5a.65.65 0 0 0 .65-.65v-2.6a.65.65 0 0 0-.65-.65H3.9Zm5.5 0a.65.65 0 0 0-.65.65v2.6a.65.65 0 0 0 .65.65h3.5a.65.65 0 0 0 .65-.65v-2.6a.65.65 0 0 0-.65-.65H9.4Zm5.6 0v3.9h3.9L17.4 10a1 1 0 0 0-.9-.6H15Z"
          />
          <circle cx="5.6" cy="18.6" r="1.5" />
          <circle cx="9.6" cy="18.6" r="1.5" />
          <circle cx="15.8" cy="18.6" r="1.5" />
        </svg>
      );
    case 'tj':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M3.2 5.4h16.6a2.3 2.3 0 0 1 2.3 2.3v8.1a1.5 1.5 0 0 1-1.5 1.5h-.9a2.8 2.8 0 0 0-5.4 0H9.7a2.8 2.8 0 0 0-5.4 0h-.9a1.5 1.5 0 0 1-1.5-1.5V6.7a1.3 1.3 0 0 1 1.3-1.3Zm.6 2.1v3.7a.6.6 0 0 0 .6.6h3.4V7.5H3.8Zm5.4 0v4.3h4V7.5h-4Zm5.4 0v4.3h4.2V7.5h-4.2Z"
          />
          <circle cx="7" cy="17.5" r="2.2" />
          <circle cx="17" cy="17.5" r="2.2" />
        </svg>
      );
    case 'mikrotrans':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M3.6 6.2h10.8a2.6 2.6 0 0 1 2.3 1.4l2.2 3.8 1.9.7a1.8 1.8 0 0 1 1.2 1.7v2a1.4 1.4 0 0 1-1.4 1.4h-.8a2.8 2.8 0 0 0-5.4 0H9.6a2.8 2.8 0 0 0-5.4 0h-.6A1.5 1.5 0 0 1 2.1 15.7V7.7a1.5 1.5 0 0 1 1.5-1.5Zm.4 2.1v3.3a.6.6 0 0 0 .6.6h3.5V8.3H4Zm5.5 0v3.9h3.4V8.3H9.5Zm4.8 0v3.9h3.2l-1.6-3a1.2 1.2 0 0 0-1-.6h-.6Z"
          />
          <circle cx="6.9" cy="17.4" r="2.2" />
          <circle cx="17.1" cy="17.4" r="2.2" />
        </svg>
      );
    case 'walk':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <circle cx="13.2" cy="4.4" r="2.2" />
          <path d="M12.2 7.5c-1.1 0-2 .6-2.5 1.6L7.4 13a1.1 1.1 0 1 0 1.9 1.1l1.4-2.3-.5 3.1-3.3 5a1.25 1.25 0 1 0 2.1 1.4l2.9-4.4 1.6 1.5 1 3a1.25 1.25 0 1 0 2.4-.8l-1.2-3.6c-.1-.3-.3-.6-.6-.9l-1.6-1.5.5-2.6 1.1 1.2c.3.3.7.5 1.2.5h1.5a1.1 1.1 0 1 0 0-2.2h-1l-1.9-2.2a3.1 3.1 0 0 0-2.4-1.3Z" />
        </svg>
      );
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
        <span>{label}</span>
      </span>
    );
  }

  // Brand Tile badge: solid squircle tile (echoing DipJKT's favicon.svg) + paper cutout side glyph + crisp ink label
  return (
    <span
      title={accessibleName}
      className={`inline-flex shrink-0 items-center rounded-[7px] border border-line bg-card font-sans font-bold leading-none tracking-[0.01em] text-ink antialiased shadow-[0_1px_2px_rgba(29,37,48,0.04)] ${
        compact
          ? 'gap-1.5 py-[3px] pl-[3px] pr-2 text-[11px]'
          : 'gap-1.5 py-[3px] pl-[3px] pr-2.5 text-[11.5px]'
      } ${className}`}
    >
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-[4.5px] text-paper ${
          compact ? 'h-5 w-[21px]' : 'h-[22px] w-6'
        }`}
        style={{ backgroundColor: MODE_TILE_BG[mode] }}
      >
        <ModeIcon
          mode={mode}
          className={compact ? 'h-[14px] w-[14px] shrink-0' : 'h-[15px] w-[15px] shrink-0'}
        />
      </span>
      <span>{label}</span>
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
            lineCode={
              leg.mode === 'walk' || leg.mode === 'ojol_moto' || leg.mode === 'ojol_car'
                ? undefined
                : leg.lineCode
            }
            compact={compact}
          />
        </span>
      ))}
    </div>
  );
}
