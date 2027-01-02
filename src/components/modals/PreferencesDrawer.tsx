import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import { RotateCcw, X } from 'lucide-react';
import { DEFAULT_PREFERENCES } from '../../engine/router';
import type { Preferences } from '../../types';

export interface PreferencesDrawerProps {
  open: boolean;
  preferences: Preferences;
  onChange: (updater: (prev: Preferences) => Preferences) => void;
  onReset: () => void;
  onClose: () => void;
  onSaveAndClose: () => void;
}

const WALK_OPTIONS = [
  { value: 250, labelKey: 'preferences.maxWalk.opt250' },
  { value: 500, labelKey: 'preferences.maxWalk.opt500' },
  { value: 1000, labelKey: 'preferences.maxWalk.opt1000' },
  { value: 1500, labelKey: 'preferences.maxWalk.opt1500' },
] as const;

const BUDGET_OPTIONS: { value: number | null; labelKey: string }[] = [
  { value: 10000, labelKey: 'preferences.maxBudget.opt10k' },
  { value: 25000, labelKey: 'preferences.maxBudget.opt25k' },
  { value: 50000, labelKey: 'preferences.maxBudget.opt50k' },
  { value: null, labelKey: 'preferences.maxBudget.optNone' },
];

const TRANSFER_OPTIONS: { value: number | null; labelKey: string }[] = [
  { value: 0, labelKey: 'preferences.maxTransfers.opt0' },
  { value: 1, labelKey: 'preferences.maxTransfers.opt1' },
  { value: 2, labelKey: 'preferences.maxTransfers.opt2' },
  { value: null, labelKey: 'preferences.maxTransfers.optAny' },
];

function SwitchRow({
  id,
  label,
  description,
  checked,
  onToggle,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onToggle: (next: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-4 rounded-[12px] border border-line bg-paper px-3.5 py-3">
      <div className="min-w-0">
        <label htmlFor={id} className="block cursor-pointer text-[13.5px] font-semibold text-ink">
          {label}
        </label>
        <p className="mt-0.5 text-[12px] leading-snug text-muted">{description}</p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onToggle(!checked)}
        className={`relative inline-flex h-8 w-14 shrink-0 items-center rounded-full border transition-colors duration-150 ${
          checked
            ? 'border-accent bg-accent'
            : 'border-line-strong bg-surface'
        }`}
      >
        <span className="sr-only">{checked ? t('common.on') : t('common.off')}</span>
        <span
          aria-hidden="true"
          className={`inline-block h-6 w-6 rounded-full bg-card transition-transform duration-150 ${
            checked ? 'translate-x-7' : 'translate-x-1'
          }`}
          style={{ boxShadow: '0 1px 3px rgba(29,37,48,0.2)' }}
        />
      </button>
    </div>
  );
}

export function PreferencesDrawer({
  open,
  preferences,
  onChange,
  onReset,
  onClose,
  onSaveAndClose,
}: PreferencesDrawerProps) {
  const { t } = useTranslation();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const getFocusable = () => {
      const root = dialogRef.current;
      if (!root) return [];
      const selectors =
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
      return Array.from(root.querySelectorAll<HTMLElement>(selectors)).filter(
        (el) => el.offsetParent !== null || el.getClientRects().length > 0,
      );
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab') {
        const focusable = getFocusable();
        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialogRef.current?.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogRef.current?.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  const isDefault =
    preferences.maxWalkMeters === DEFAULT_PREFERENCES.maxWalkMeters &&
    preferences.allowOjolMoto === DEFAULT_PREFERENCES.allowOjolMoto &&
    preferences.allowOjolCar === DEFAULT_PREFERENCES.allowOjolCar &&
    preferences.maxBudgetIdr === DEFAULT_PREFERENCES.maxBudgetIdr &&
    preferences.maxTransfers === DEFAULT_PREFERENCES.maxTransfers;

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center lg:items-stretch lg:justify-end"
          role="dialog"
          aria-modal="true"
          aria-labelledby="preferences-dialog-title"
        >
          {/* Backdrop */}
          <motion.button
            type="button"
            aria-label={t('nav.close')}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="absolute inset-0 bg-ink/35 backdrop-blur-[2px]"
          />

          {/* Drawer surface */}
          <motion.div
            ref={dialogRef}
            initial={{ y: '100%', opacity: 0.9 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0.9 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="relative flex max-h-[88dvh] w-full flex-col rounded-t-[20px] border border-line bg-card text-ink lg:h-full lg:max-h-none lg:max-w-[420px] lg:rounded-l-[20px] lg:rounded-tr-none"
            style={{
              boxShadow: 'var(--shadow-panel)',
              paddingBottom: 'var(--safe-bottom)',
            }}
          >
            {/* Mobile drag notch indicator */}
            <div className="flex justify-center pt-2.5 lg:hidden" aria-hidden="true">
              <span className="h-1 w-10 rounded-full bg-ink/18" />
            </div>

            {/* Header */}
            <header className="flex items-start justify-between gap-4 border-b border-line px-6 pb-4 pt-4 lg:pt-6">
              <div className="min-w-0">
                <h2
                  id="preferences-dialog-title"
                  className="text-[18px] font-bold tracking-[-0.02em] text-ink"
                >
                  {t('preferences.title')}
                </h2>
                <p className="mt-1 text-[13px] leading-snug text-muted">
                  {t('preferences.subtitle')}
                </p>
              </div>
              <button
                ref={closeBtnRef}
                type="button"
                onClick={onClose}
                aria-label={t('nav.close')}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] border border-line bg-paper text-ink transition-colors hover:bg-surface lg:h-9 lg:w-9"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </header>

            {/* Controls — explicit flex gap so Tailwind v4 never collapses space-y-* */}
            <div className="scroll-subtle flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 pb-8 pt-6">
              {/* 1. Max walk */}
              <fieldset className="flex flex-col gap-2 border-0 p-0">
                <legend className="text-[13.5px] font-bold text-ink">
                  {t('preferences.maxWalk.label')}
                </legend>
                <p className="text-[12px] leading-snug text-muted">
                  {t('preferences.maxWalk.helper')}
                </p>
                <div className="grid grid-cols-2 gap-2 pt-1.5 sm:grid-cols-4">
                  {WALK_OPTIONS.map((opt) => {
                    const active = preferences.maxWalkMeters === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          onChange((prev) => ({ ...prev, maxWalkMeters: opt.value }))
                        }
                        className={`min-h-[44px] rounded-[10px] border px-2 text-[12.5px] font-semibold tabular-nums transition-colors duration-150 ${
                          active
                            ? 'border-ink bg-ink text-card'
                            : 'border-line bg-paper text-ink hover:bg-surface/70'
                        }`}
                      >
                        {t(opt.labelKey)}
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              {/* 2. Ride-hailing comfort */}
              <div className="flex flex-col gap-3 border-t border-line pt-6">
                <SwitchRow
                  id="pref-ojol-moto"
                  label={t('preferences.ojolMoto.label')}
                  description={t('preferences.ojolMoto.desc')}
                  checked={preferences.allowOjolMoto}
                  onToggle={(next) =>
                    onChange((prev) => ({ ...prev, allowOjolMoto: next }))
                  }
                />
                <SwitchRow
                  id="pref-ojol-car"
                  label={t('preferences.ojolCar.label')}
                  description={t('preferences.ojolCar.desc')}
                  checked={preferences.allowOjolCar}
                  onToggle={(next) =>
                    onChange((prev) => ({ ...prev, allowOjolCar: next }))
                  }
                />
              </div>

              {/* 3. Max budget */}
              <div className="border-t border-line pt-6">
                <fieldset className="flex flex-col gap-2 border-0 p-0">
                  <legend className="text-[13.5px] font-bold text-ink">
                    {t('preferences.maxBudget.label')}
                  </legend>
                  <p className="text-[12px] leading-snug text-muted">
                    {t('preferences.maxBudget.helper')}
                  </p>
                  <div className="grid grid-cols-2 gap-2 pt-1.5">
                    {BUDGET_OPTIONS.map((opt) => {
                      const active = preferences.maxBudgetIdr === opt.value;
                      return (
                        <button
                          key={String(opt.value)}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            onChange((prev) => ({ ...prev, maxBudgetIdr: opt.value }))
                          }
                          className={`min-h-[44px] rounded-[10px] border px-2.5 text-[12.5px] font-semibold tabular-nums transition-colors duration-150 ${
                            active
                              ? 'border-ink bg-ink text-card'
                              : 'border-line bg-paper text-ink hover:bg-surface/70'
                          }`}
                        >
                          {t(opt.labelKey)}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              </div>

              {/* 4. Max transfers */}
              <div className="border-t border-line pt-6">
                <fieldset className="flex flex-col gap-2 border-0 p-0">
                  <legend className="text-[13.5px] font-bold text-ink">
                    {t('preferences.maxTransfers.label')}
                  </legend>
                  <p className="text-[12px] leading-snug text-muted">
                    {t('preferences.maxTransfers.helper')}
                  </p>
                  <div className="grid grid-cols-2 gap-2 pt-1.5">
                    {TRANSFER_OPTIONS.map((opt) => {
                      const active = preferences.maxTransfers === opt.value;
                      return (
                        <button
                          key={String(opt.value)}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            onChange((prev) => ({ ...prev, maxTransfers: opt.value }))
                          }
                          className={`min-h-[44px] rounded-[10px] border px-2.5 text-[12.5px] font-semibold transition-colors duration-150 ${
                            active
                              ? 'border-ink bg-ink text-card'
                              : 'border-line bg-paper text-ink hover:bg-surface/70'
                          }`}
                        >
                          {t(opt.labelKey)}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              </div>

              <p className="rounded-[12px] border border-line bg-paper px-3.5 py-2.5 text-[12px] leading-snug text-muted">
                {t('preferences.localNote')}
              </p>
            </div>

            {/* Footer actions */}
            <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-line bg-card px-6 py-4">
              <button
                type="button"
                disabled={isDefault}
                onClick={onReset}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border border-line px-3 text-[13px] font-semibold text-ink transition-colors hover:bg-surface disabled:cursor-not-allowed disabled:opacity-45"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('preferences.reset')}</span>
              </button>

              <button
                type="button"
                onClick={onSaveAndClose}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-accent px-5 text-[13.5px] font-semibold text-accent-ink transition-colors hover:bg-accent-hover active:scale-[0.985]"
              >
                {t('preferences.save')}
              </button>
            </footer>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
