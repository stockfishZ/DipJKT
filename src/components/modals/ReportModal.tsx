import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import { CheckCircle2, Flag, Loader2, X } from 'lucide-react';
import { ApiClientError, submitMistakeReport } from '../../lib/api';
import { loadMistakeReports, saveMistakeReport } from '../../lib/storage';
import type { MistakeCategory, RouteOption } from '../../types';

const CATEGORIES: MistakeCategory[] = [
  'wrongStop',
  'missingRoute',
  'closedEntrance',
  'badEstimate',
  'other',
];

export interface ReportModalProps {
  open: boolean;
  route: RouteOption | null;
  routeSummary: string | null;
  backendStatus: 'checking' | 'connected' | 'offline';
  onClose: () => void;
  onSubmitted?: (info: { source: 'server' | 'local'; count: number }) => void;
  onBackendReachability?: (reachable: boolean) => void;
}

export function ReportModal({
  open,
  route,
  routeSummary,
  backendStatus,
  onClose,
  onSubmitted,
  onBackendReachability,
}: ReportModalProps) {
  const { t } = useTranslation();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const submitAbortRef = useRef<AbortController | null>(null);

  const [category, setCategory] = useState<MistakeCategory | null>(null);
  const [note, setNote] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submitSource, setSubmitSource] = useState<'server' | 'local'>('local');
  const [savedCount, setSavedCount] = useState(0);

  // Reset form fields ONLY when the modal transitions open (never on parent re-renders)
  useEffect(() => {
    if (!open) {
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      return;
    }
    setCategory(null);
    setNote('');
    setValidationError(null);
    setSubmitting(false);
    setSubmitted(false);
    setSubmitSource('local');
    setSavedCount(loadMistakeReports().length);
    closeBtnRef.current?.focus();
  }, [open]);

  // Attach Escape + Tab focus trap & restore trigger focus on close
  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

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

  const saveLocally = (pickedCategory: MistakeCategory, trimmedNote: string) => {
    saveMistakeReport({
      routeId: route?.id,
      routeSummary: routeSummary ?? undefined,
      category: pickedCategory,
      note: trimmedNote,
    });
    const nextCount = loadMistakeReports().length;
    setSubmitSource('local');
    setSavedCount(nextCount);
    setSubmitted(true);
    setValidationError(null);
    onSubmitted?.({ source: 'local', count: nextCount });
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    if (!category) {
      setValidationError(t('report.validationCategory'));
      return;
    }

    const trimmedNote = note.trim();
    if (trimmedNote.length < 5) {
      setValidationError(t('report.validationNoteMin'));
      return;
    }
    if (trimmedNote.length > 1000) {
      setValidationError(t('report.notePlaceholder'));
      return;
    }

    // If we already know the server is offline, persist locally without stalling
    if (backendStatus === 'offline') {
      saveLocally(category, trimmedNote);
      return;
    }

    setSubmitting(true);
    setValidationError(null);

    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;

    try {
      const response = await submitMistakeReport(
        {
          routeId: route?.id,
          routeSummary: routeSummary ?? undefined,
          category,
          note: trimmedNote,
        },
        controller.signal,
      );
      setSubmitSource('server');
      setSavedCount(response.totalCount);
      setSubmitted(true);
      onBackendReachability?.(true);
      onSubmitted?.({ source: 'server', count: response.totalCount });
    } catch (err) {
      if (err instanceof ApiClientError && err.isAborted) {
        return;
      }
      if (err instanceof ApiClientError && err.status === 429) {
        setValidationError(t('report.rateLimited'));
        return;
      }
      if (err instanceof ApiClientError && err.code === 'noteTooShort') {
        setValidationError(t('report.validationNoteMin'));
        return;
      }
      if (err instanceof ApiClientError && !err.isNetworkError && err.status >= 400 && err.status < 500) {
        setValidationError(err.message);
        return;
      }
      onBackendReachability?.(false);
      saveLocally(category, trimmedNote);
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
      }
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-5"
          role="dialog"
          aria-modal="true"
          aria-labelledby="report-modal-title"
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

          {/* Dialog */}
          <motion.div
            ref={dialogRef}
            initial={{ y: 20, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 16, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="relative w-full max-w-[460px] rounded-t-[20px] border border-line bg-card text-ink sm:rounded-[20px]"
            style={{
              boxShadow: 'var(--shadow-panel)',
              paddingBottom: 'var(--safe-bottom)',
            }}
          >
            <div className="flex justify-center pt-2.5 sm:hidden" aria-hidden="true">
              <span className="h-1 w-10 rounded-full bg-ink/18" />
            </div>

            <header className="flex items-start justify-between gap-3 border-b border-line px-5 pb-3.5 pt-3.5 sm:pt-5">
              <div>
                <h2
                  id="report-modal-title"
                  className="m-0 flex items-center gap-2 text-[17px] font-bold tracking-[-0.02em] text-ink"
                >
                  <Flag className="h-4 w-4 text-accent" aria-hidden="true" />
                  <span>{t('report.title')}</span>
                </h2>
                <p className="m-0 mt-1 text-[12.5px] leading-snug text-muted">
                  {t('report.subtitle')}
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

            {submitted ? (
              <div className="flex flex-col gap-4 px-6 py-6 text-center">
                <span className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-full bg-ok-bg text-ok">
                  <CheckCircle2 className="h-6 w-6" aria-hidden="true" />
                </span>
                <div className="flex flex-col gap-1.5">
                  <h3 className="text-[16px] font-bold text-ink">
                    {submitSource === 'server'
                      ? t('report.confirmTitleServer')
                      : t('report.confirmTitle')}
                  </h3>
                  <p className="text-[13px] leading-relaxed text-muted">
                    {submitSource === 'server'
                      ? t('report.confirmBodyServer')
                      : t('report.confirmBodyOffline')}
                  </p>
                  <p className="pt-1 text-[12px] font-semibold text-ink tabular-nums">
                    {submitSource === 'server'
                      ? t('report.serverReportsCount', { count: savedCount })
                      : t('report.localReportsCount', { count: savedCount })}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-[10px] bg-accent px-5 text-[13.5px] font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
                >
                  {t('report.doneButton')}
                </button>
              </div>
            ) : (
              <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4 px-6 py-5">
                {/* Attached route summary */}
                <div className="rounded-[12px] border border-line bg-paper px-3.5 py-2.5">
                  <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
                    {t('report.attachedRoute')}
                  </div>
                  <div className="mt-0.5 text-[12.5px] font-semibold text-ink">
                    {routeSummary || t('report.noRouteAttached')}
                  </div>
                </div>

                {/* 5 category chips */}
                <fieldset className="flex flex-col gap-2 border-0 p-0">
                  <legend className="text-[13px] font-bold text-ink">
                    {t('report.categoryLabel')}
                  </legend>
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    {CATEGORIES.map((cat) => {
                      const active = category === cat;
                      return (
                        <button
                          key={cat}
                          type="button"
                          disabled={submitting}
                          aria-pressed={active}
                          onClick={() => {
                            setCategory(cat);
                            setValidationError(null);
                          }}
                          className={`inline-flex min-h-[44px] items-center rounded-full border px-3 text-[12.5px] font-semibold transition-colors disabled:opacity-60 lg:min-h-[36px] ${
                            active
                              ? 'border-ink bg-ink text-card'
                              : 'border-line bg-paper text-ink hover:bg-surface/70'
                          }`}
                        >
                          {t(`report.categories.${cat}`)}
                        </button>
                      );
                    })}
                  </div>
                  {validationError && (
                    <p role="alert" className="text-[12px] font-semibold text-danger">
                      {validationError}
                    </p>
                  )}
                </fieldset>

                {/* Note (minimum 5 characters) */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="report-note-input" className="block text-[13px] font-bold text-ink">
                      {t('report.noteLabel')}
                    </label>
                    <span className="tabular-nums text-[11px] font-medium text-muted">
                      {note.length}/1000
                    </span>
                  </div>
                  <textarea
                    id="report-note-input"
                    rows={3}
                    maxLength={1000}
                    minLength={5}
                    disabled={submitting}
                    value={note}
                    onChange={(e) => {
                      setNote(e.target.value);
                      if (validationError) setValidationError(null);
                    }}
                    placeholder={t('report.notePlaceholder')}
                    aria-invalid={Boolean(validationError && note.trim().length < 5)}
                    className="w-full resize-none rounded-[12px] border border-line bg-paper px-3 py-2.5 text-[13px] text-ink placeholder:text-muted/85 focus:border-accent focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent disabled:opacity-60"
                  />
                  {note.trim().length > 0 && note.trim().length < 5 && !validationError && (
                    <p className="text-[11.5px] font-medium text-muted">
                      {t('report.noteMinHint')}
                    </p>
                  )}
                </div>

                {/* Actions */}
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={onClose}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-[10px] border border-line bg-paper px-4 text-[13px] font-semibold text-ink transition-colors hover:bg-surface disabled:opacity-60"
                  >
                    {t('report.cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] bg-accent px-5 text-[13.5px] font-semibold text-accent-ink transition-colors hover:bg-accent-hover active:scale-[0.985] disabled:cursor-wait disabled:opacity-75"
                  >
                    {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                    <span>{t('report.submit')}</span>
                  </button>
                </div>
              </form>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
