import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  CreditCard,
  Repeat,
  TrainFront,
  X,
} from 'lucide-react';
import {
  TUTORIAL_CARDS,
  TUTORIAL_MODE_ROWS,
  TUTORIAL_PAYMENT_METHODS,
  TUTORIAL_SECTION_ORDER,
  type TutorialSectionId,
} from '../../data/tutorial';
import type { Lang } from '../../types';

const Tutorial3DStory = lazy(() => import('./tutorial3d/Tutorial3DStory'));

export interface TutorialDrawerProps {
  open: boolean;
  lang: Lang;
  onClose: () => void;
}

const SECTION_ICON: Record<TutorialSectionId, typeof TrainFront> = {
  modes: TrainFront,
  payment: CreditCard,
  mikrotrans: Repeat,
  directions: Compass,
};

function MikrotransLoopDiagram({ lang }: { lang: Lang }) {
  return (
    <div className="rounded-[12px] border border-warn/25 bg-warn-bg/65 p-3">
      <svg
        viewBox="0 0 320 112"
        className="h-auto w-full"
        role="img"
        aria-label={
          lang === 'en'
            ? 'One-way Mikrotrans loop diagram showing curb hail side and travel arrows'
            : 'Diagram loop Mikrotrans searah yang menunjukkan sisi trotoar dan panah arah'
        }
      >
        <rect x="8" y="8" width="304" height="96" rx="12" fill="#fcfbf9" stroke="rgba(29,37,48,0.12)" />
        {/* Road loop */}
        <rect
          x="36"
          y="26"
          width="248"
          height="58"
          rx="29"
          fill="none"
          stroke="#d97706"
          strokeWidth="3.5"
          strokeDasharray="8 6"
        />
        {/* Top arrow (left -> right) */}
        <path
          d="M154 20 L166 26 L154 32"
          fill="none"
          stroke="#9a4d00"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Bottom arrow (right -> left) */}
        <path
          d="M166 78 L154 84 L166 90"
          fill="none"
          stroke="#9a4d00"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Hail spot marker */}
        <circle cx="96" cy="26" r="6" fill="#1d2530" stroke="#fcfbf9" strokeWidth="2" />
        <text
          x="96"
          y="48"
          textAnchor="middle"
          fontSize="10.5"
          fontWeight="700"
          fill="#1d2530"
          fontFamily="Manrope, system-ui, sans-serif"
        >
          {lang === 'en' ? 'Hail curb' : 'Sisi stop'}
        </text>
        {/* Opposite side warning */}
        <circle cx="224" cy="84" r="5" fill="#fcfbf9" stroke="#9f2222" strokeWidth="2" />
        <text
          x="224"
          y="67"
          textAnchor="middle"
          fontSize="10.5"
          fontWeight="600"
          fill="#9f2222"
          fontFamily="Manrope, system-ui, sans-serif"
        >
          {lang === 'en' ? 'Opposite side' : 'Arah balik'}
        </text>
        {/* Center label */}
        <text
          x="160"
          y="59"
          textAnchor="middle"
          fontSize="10"
          fontWeight="600"
          fill="#5a6270"
          fontFamily="JetBrains Mono, monospace"
        >
          JAK LOOP →
        </text>
      </svg>
    </div>
  );
}

export function TutorialDrawer({ open, lang, onClose }: TutorialDrawerProps) {
  const { t } = useTranslation();
  const [viewMode, setViewMode] = useState<'story' | 'details'>('story');
  const [activeIndex, setActiveIndex] = useState(0);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    closeBtnRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const activeId = TUTORIAL_SECTION_ORDER[activeIndex];
  const activeCard =
    TUTORIAL_CARDS.find((card) => card.id === activeId) ?? TUTORIAL_CARDS[0];
  const total = TUTORIAL_SECTION_ORDER.length;

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center lg:items-center lg:p-5"
          role="dialog"
          aria-modal="true"
          aria-labelledby="tutorial-dialog-title"
        >
          {/* Backdrop */}
          <motion.button
            type="button"
            aria-label={t('tutorial.closeButton')}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="absolute inset-0 bg-ink/35 backdrop-blur-[2px]"
          />

          {/* Panel */}
          <motion.div
            initial={{ y: 24, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 20, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className={`relative flex w-full max-w-[660px] flex-col overflow-hidden rounded-t-[20px] border border-line text-ink lg:rounded-[20px] ${
              viewMode === 'story'
                ? 'h-[86dvh] max-h-[760px] min-h-0 bg-[#f2f0eb]'
                : 'max-h-[90dvh] bg-card'
            }`}
            style={{
              boxShadow: 'var(--shadow-panel)',
              paddingBottom: 'var(--safe-bottom)',
            }}
          >
            {/* Mobile grab bar */}
            <div className="flex justify-center pt-2.5 lg:hidden" aria-hidden="true">
              <span className="h-1 w-10 rounded-full bg-ink/18" />
            </div>

            {/* Header */}
            <header
              className={`flex items-center justify-between gap-2 px-5 pb-3 pt-3 lg:pt-4 ${
                viewMode === 'story' ? 'bg-[#f2f0eb]' : 'border-b border-line'
              }`}
            >
              <div className="min-w-0">
                <h2
                  id="tutorial-dialog-title"
                  className="m-0 truncate text-[17px] font-bold tracking-[-0.02em] text-ink"
                >
                  {t('tutorial.title')}
                </h2>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <div
                  className="inline-flex items-center gap-0.5 rounded-full border border-line bg-paper/90 p-0.5"
                  role="group"
                  aria-label={t('tutorial.navLabel')}
                >
                  <button
                    type="button"
                    aria-pressed={viewMode === 'story'}
                    onClick={() => setViewMode('story')}
                    className={`rounded-full px-2.5 py-1 text-[11.5px] font-bold transition-colors ${
                      viewMode === 'story'
                        ? 'bg-ink text-card'
                        : 'text-muted hover:text-ink'
                    }`}
                  >
                    {t('tutorial.viewStory')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={viewMode === 'details'}
                    onClick={() => setViewMode('details')}
                    className={`rounded-full px-2.5 py-1 text-[11.5px] font-bold transition-colors ${
                      viewMode === 'details'
                        ? 'bg-ink text-card'
                        : 'text-muted hover:text-ink'
                    }`}
                  >
                    {t('tutorial.viewDetails')}
                  </button>
                </div>
                <button
                  ref={closeBtnRef}
                  type="button"
                  onClick={onClose}
                  aria-label={t('tutorial.closeButton')}
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border border-line bg-paper text-ink transition-colors hover:bg-surface lg:h-9 lg:w-9"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </header>

            {viewMode === 'story' ? (
              <Suspense
                fallback={
                  <div className="flex min-h-0 flex-1 items-center justify-center bg-[#f2f0eb] text-[13px] font-bold text-muted">
                    {t('tutorial.loading3d')}
                  </div>
                }
              >
                <Tutorial3DStory lang={lang} />
              </Suspense>
            ) : (
              <>
            {/* Topic selector tabs */}
            <nav
              aria-label={t('tutorial.navLabel')}
              className="no-scrollbar flex items-center gap-1.5 overflow-x-auto border-b border-line bg-paper/70 px-5 py-2.5"
            >
              {TUTORIAL_SECTION_ORDER.map((sectionId, idx) => {
                const Icon = SECTION_ICON[sectionId];
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={sectionId}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => setActiveIndex(idx)}
                    className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12.5px] font-semibold transition-colors lg:min-h-[34px] ${
                      isActive
                        ? 'border-ink bg-ink text-card'
                        : 'border-line bg-card text-ink hover:bg-surface/70'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t(`tutorial.sections.${sectionId}`)}</span>
                  </button>
                );
              })}
            </nav>

            {/* Card body */}
            <div className="scroll-subtle flex-1 overflow-y-auto px-6 py-5">
              <AnimatePresence mode="wait">
                <motion.div
                  key={activeCard.id}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
                  className="flex flex-col gap-4"
                >
                  <div>
                    <h3 className="text-[16px] font-bold tracking-[-0.015em] text-ink">
                      {activeCard.title[lang]}
                    </h3>
                    <p className="mt-1 text-[13.5px] leading-relaxed text-muted">
                      {activeCard.summary[lang]}
                    </p>
                  </div>

                  {/* Special visual block per section */}
                  {activeCard.id === 'modes' && (
                    <div className="flex flex-col gap-2">
                      {TUTORIAL_MODE_ROWS.map((row) => (
                        <div
                          key={row.mode}
                          className="rounded-[12px] border border-line bg-paper p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-2 text-[13.5px] font-bold text-ink">
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{ backgroundColor: row.color }}
                                aria-hidden="true"
                              />
                              {row.name[lang]}
                            </span>
                            <span className="tabular-nums font-mono-code text-[11.5px] font-medium text-muted">
                              {row.typicalWait[lang]}
                            </span>
                          </div>
                          <p className="mt-1 text-[12px] leading-snug text-ink/85">
                            {row.coverage[lang]}
                          </p>
                          <p className="mt-1 text-[11.5px] leading-snug text-muted">
                            {row.boarding[lang]}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}

                  {activeCard.id === 'payment' && (
                    <div className="flex flex-col gap-2.5">
                      <div className="inline-flex w-fit items-center gap-1.5 rounded-full bg-ok-bg px-2.5 py-1 text-[12px] font-semibold text-ok">
                        <CreditCard className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('tutorial.tapInOutRule')}
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {TUTORIAL_PAYMENT_METHODS.map((method) => (
                          <div
                            key={method.id}
                            className="rounded-[12px] border border-line bg-paper p-3"
                          >
                            <div className="text-[13.5px] font-bold text-ink">
                              {method.name}
                            </div>
                            <div className="text-[11.5px] font-medium text-muted">
                              {method.issuer[lang]}
                            </div>
                            <p className="mt-1.5 text-[11.5px] leading-snug text-ink/85">
                              {method.note[lang]}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeCard.id === 'mikrotrans' && (
                    <MikrotransLoopDiagram lang={lang} />
                  )}

                  {/* Scannable tips */}
                  <div className="flex flex-col gap-2">
                    {activeCard.tips.map((tip) => (
                      <div
                        key={tip.id}
                        className="rounded-[12px] border border-line bg-card p-3"
                      >
                        <div className="text-[13px] font-bold text-ink">
                          {tip.title[lang]}
                        </div>
                        <p className="mt-1 text-[12.5px] leading-snug text-muted">
                          {tip.body[lang]}
                        </p>
                      </div>
                    ))}
                  </div>

                  <p className="text-[11.5px] leading-snug text-muted">
                    {t('tutorial.footerNote')}
                  </p>
                </motion.div>
              </AnimatePresence>
            </div>

            {/* Footer stepper */}
            <footer className="flex items-center justify-between gap-2 border-t border-line bg-card px-5 py-3">
              <button
                type="button"
                disabled={activeIndex === 0}
                onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-[10px] border border-line px-3 text-[13px] font-semibold text-ink transition-colors hover:bg-surface disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                <span>{t('tutorial.previous')}</span>
              </button>

              <span className="tabular-nums font-mono-code text-[12px] font-medium text-muted">
                {t('tutorial.cardProgress', { current: activeIndex + 1, total })}
              </span>

              {activeIndex < total - 1 ? (
                <button
                  type="button"
                  onClick={() => setActiveIndex((i) => Math.min(total - 1, i + 1))}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-[10px] bg-accent px-4 text-[13px] font-semibold text-accent-ink transition-colors hover:bg-accent-hover"
                >
                  <span>{t('tutorial.next')}</span>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex min-h-[44px] items-center rounded-[10px] bg-ink px-4 text-[13px] font-semibold text-card transition-colors hover:bg-ink/90"
                >
                  {t('common.done')}
                </button>
              )}
            </footer>
              </>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
