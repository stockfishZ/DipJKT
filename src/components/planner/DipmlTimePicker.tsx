import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Clock, RotateCcw, X } from 'lucide-react';
import { wibNow } from '../../engine/dipml';

export interface DipmlTimePickerProps {
  /** null = live current WIB day */
  dayOfWeek: number | null;
  /** null = live current WIB hour */
  hour: number | null;
  onChange: (next: { dayOfWeek: number | null; hour: number | null }) => void;
  compact?: boolean;
}

interface PresetDef {
  id: 'now' | 'peak' | 'fri' | 'cfd' | 'weekend';
  dayOfWeek: number | null;
  hour: number | null;
  labelKey: string;
  tagKey?: string;
}

const PRESETS: PresetDef[] = [
  { id: 'now', dayOfWeek: null, hour: null, labelKey: 'dipml.time.presetNow' },
  {
    id: 'peak',
    dayOfWeek: 2,
    hour: 18,
    labelKey: 'dipml.time.presetPeak',
    tagKey: 'dipml.time.presetPeakTag',
  },
  {
    id: 'fri',
    dayOfWeek: 4,
    hour: 19,
    labelKey: 'dipml.time.presetFri',
    tagKey: 'dipml.time.presetFriTag',
  },
  {
    id: 'cfd',
    dayOfWeek: 6,
    hour: 8,
    labelKey: 'dipml.time.presetCfd',
    tagKey: 'dipml.time.presetCfdTag',
  },
  {
    id: 'weekend',
    dayOfWeek: 6,
    hour: 18,
    labelKey: 'dipml.time.presetWeekend',
    tagKey: 'dipml.time.presetWeekendTag',
  },
];

const HOURS = Array.from({ length: 24 }, (_, idx) => idx);
const DAYS = [0, 1, 2, 3, 4, 5, 6] as const;

export function DipmlTimePicker({
  dayOfWeek,
  hour,
  onChange,
  compact = false,
}: DipmlTimePickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; width: number }>({
    top: 120,
    left: 12,
    width: 296,
  });

  const isNow = dayOfWeek === null && hour === null;
  const nowRef = wibNow();
  const activeDay = dayOfWeek ?? nowRef.dayOfWeek;
  const activeHour = hour !== null ? Math.floor(hour) : Math.floor(nowRef.hour);
  const paddedHour = String(activeHour).padStart(2, '0');
  const dayLabel = t(`dipml.days.${activeDay}`);

  const slotText = t('dipml.time.slotLabel', { day: dayLabel, hour: paddedHour });
  const pillLabel = isNow
    ? compact
      ? `${t('dipml.time.nowShort')} · ${paddedHour}:00`
      : `${t('dipml.time.now')} · ${slotText}`
    : slotText;

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const width = Math.min(308, vw - margin * 2);

    let left = rect.left;
    if (left + width > vw - margin) {
      left = Math.max(margin, vw - margin - width);
    }
    if (left < margin) left = margin;

    const estHeight = 290;
    const openAbove = rect.bottom + 8 + estHeight > vh - margin && rect.top - 8 > estHeight * 0.65;
    const top = openAbove
      ? Math.max(margin, rect.top - Math.min(estHeight, rect.top - margin) - 6)
      : Math.min(vh - margin - 180, rect.bottom + 6);

    setPopoverPos({
      top: Math.round(top),
      left: Math.round(left),
      width: Math.round(width),
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open]);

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
      if (
        popoverRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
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
  }, [open]);

  const applyPreset = (preset: PresetDef) => {
    onChange({ dayOfWeek: preset.dayOfWeek, hour: preset.hour });
    setOpen(false);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('dipml.time.ariaLabel')}
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-semibold leading-none transition-colors duration-150 min-h-[44px] lg:min-h-[32px] lg:text-[12px] ${
          isNow
            ? 'border-line bg-card/96 text-ink hover:bg-surface/65'
            : 'border-accent/45 bg-[#e6eef3] text-[#1d4058] hover:bg-[#d8e5ee]'
        }`}
        style={{ boxShadow: compact ? 'var(--shadow-float)' : undefined }}
      >
        <Clock
          className={`h-3.5 w-3.5 shrink-0 ${isNow ? 'text-muted' : 'text-accent'}`}
          aria-hidden="true"
        />
        <span className="tabular-nums whitespace-nowrap">{pillLabel}</span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t('dipml.time.popoverTitle')}
            style={{
              top: `${popoverPos.top}px`,
              left: `${popoverPos.left}px`,
              width: `${popoverPos.width}px`,
              boxShadow: 'var(--shadow-panel)',
            }}
            className="fixed z-50 flex flex-col gap-3 rounded-[14px] border border-line bg-card p-3.5 text-ink"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-[13.5px] font-bold leading-snug text-ink">
                  {t('dipml.time.popoverTitle')}
                </h3>
                <p className="mt-0.5 text-[11.5px] leading-snug text-muted">
                  {t('dipml.time.popoverDesc')}
                </p>
              </div>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setOpen(false)}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-muted transition-colors hover:bg-surface hover:text-ink lg:h-8 lg:w-8"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Quick presets */}
            <div className="flex flex-col gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                {t('dipml.time.presetsLabel')}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map((preset) => {
                  const isActive =
                    preset.dayOfWeek === null
                      ? isNow
                      : dayOfWeek === preset.dayOfWeek &&
                        hour !== null &&
                        Math.floor(hour) === preset.hour;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={isActive}
                      onClick={() => applyPreset(preset)}
                      className={`inline-flex min-h-[44px] items-center gap-1 rounded-[10px] border px-2.5 text-[12px] font-semibold transition-colors lg:min-h-[34px] ${
                        isActive
                          ? 'border-ink bg-ink text-card'
                          : 'border-line bg-paper text-ink hover:border-line-strong hover:bg-surface/70'
                      }`}
                    >
                      <span className="tabular-nums">{t(preset.labelKey)}</span>
                      {preset.tagKey && (
                        <span
                          className={`text-[10px] font-semibold ${
                            isActive ? 'text-card/75' : 'text-muted'
                          }`}
                        >
                          {t(preset.tagKey)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Day & Hour selectors */}
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-[10.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                  {t('dipml.time.dayLabel')}
                </span>
                <select
                  value={activeDay}
                  onChange={(e) =>
                    onChange({
                      dayOfWeek: Number(e.target.value),
                      hour: activeHour,
                    })
                  }
                  className="min-h-[44px] w-full rounded-[10px] border border-line bg-paper px-2.5 text-[13px] font-semibold text-ink lg:min-h-[36px]"
                >
                  {DAYS.map((d) => (
                    <option key={d} value={d}>
                      {t(`dipml.daysFull.${d}`)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[10.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                  {t('dipml.time.hourLabel')}
                </span>
                <select
                  value={activeHour}
                  onChange={(e) =>
                    onChange({
                      dayOfWeek: activeDay,
                      hour: Number(e.target.value),
                    })
                  }
                  className="min-h-[44px] w-full rounded-[10px] border border-line bg-paper px-2.5 font-mono-code text-[13px] font-semibold tabular-nums text-ink lg:min-h-[36px]"
                >
                  {HOURS.map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {!isNow && (
              <button
                type="button"
                onClick={() => {
                  onChange({ dayOfWeek: null, hour: null });
                  setOpen(false);
                }}
                className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] border border-line bg-paper px-3 text-[12px] font-semibold text-accent transition-colors hover:bg-surface/70 lg:min-h-[34px]"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('dipml.time.resetToNow')}</span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
