import { useTranslation } from 'react-i18next';
import { BookOpen, Flag, SlidersHorizontal } from 'lucide-react';
import type { Lang } from '../../types';

export interface TopControlsProps {
  lang: Lang;
  onChangeLang: (lang: Lang) => void;
  onOpenPreferences: () => void;
  onOpenTutorial: () => void;
  onOpenReport: () => void;
  hasCustomPreferences?: boolean;
  variant?: 'desktop' | 'mobile' | 'home';
}

export function TopControls({
  lang,
  onChangeLang,
  onOpenPreferences,
  onOpenTutorial,
  onOpenReport,
  hasCustomPreferences = false,
  variant = 'desktop',
}: TopControlsProps) {
  const { t } = useTranslation();
  const nextLang: Lang = lang === 'en' ? 'id' : 'en';

  if (variant === 'home') {
    return (
      <nav
        aria-label={t('nav.menu')}
        className="inline-flex items-center rounded-full border border-line bg-card/86 px-1 py-0.5 backdrop-blur-sm"
        style={{ boxShadow: 'var(--shadow-float)' }}
      >
        <button
          type="button"
          onClick={() => onChangeLang(nextLang)}
          aria-label={lang === 'en' ? t('nav.switchToId') : t('nav.switchToEn')}
          className="inline-flex h-11 min-w-[44px] items-center justify-center rounded-full px-2 text-[12px] font-bold tracking-tight text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98] lg:h-9 lg:min-w-[40px]"
        >
          <span className="font-mono-code">{lang === 'en' ? 'EN' : 'ID'}</span>
        </button>

        <span className="h-4 w-px bg-line" aria-hidden="true" />

        <button
          type="button"
          onClick={onOpenPreferences}
          aria-label={t('nav.preferencesAria')}
          title={t('nav.preferences')}
          className="relative inline-flex h-11 min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-semibold text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98] lg:h-9"
        >
          <SlidersHorizontal className="h-[15px] w-[15px] shrink-0 text-muted" aria-hidden="true" />
          <span className="hidden min-[440px]:inline">{t('nav.preferencesShort')}</span>
          {hasCustomPreferences && (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent max-[439px]:absolute max-[439px]:right-2 max-[439px]:top-2"
              aria-hidden="true"
            />
          )}
        </button>

        <span className="h-4 w-px bg-line" aria-hidden="true" />

        <button
          type="button"
          onClick={onOpenTutorial}
          aria-label={t('nav.tutorialAria')}
          title={t('nav.tutorialFull')}
          className="inline-flex h-11 min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-semibold text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98] lg:h-9"
        >
          <BookOpen className="h-[15px] w-[15px] shrink-0 text-muted" aria-hidden="true" />
          <span className="hidden min-[480px]:inline">{t('nav.tutorial')}</span>
        </button>

        <span className="h-4 w-px bg-line" aria-hidden="true" />

        <button
          type="button"
          onClick={onOpenReport}
          aria-label={t('routeDetail.reportMistake')}
          title={t('routeDetail.reportMistake')}
          className="inline-flex h-11 min-w-[44px] items-center justify-center rounded-full px-2.5 text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98] lg:h-9 lg:min-w-[40px]"
        >
          <Flag className="h-[15px] w-[15px] shrink-0 text-muted" aria-hidden="true" />
        </button>
      </nav>
    );
  }

  if (variant === 'mobile') {
    return (
      <nav aria-label={t('nav.menu')} className="flex shrink-0 items-center">
        <button
          type="button"
          onClick={() => onChangeLang(nextLang)}
          aria-label={lang === 'en' ? t('nav.switchToId') : t('nav.switchToEn')}
          className="inline-flex h-11 min-w-[44px] items-center justify-center rounded-full px-1.5 text-[12px] font-bold tracking-tight text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98]"
        >
          <span className="font-mono-code">{lang === 'en' ? 'EN' : 'ID'}</span>
        </button>

        <span className="h-4 w-px bg-line" aria-hidden="true" />

        <button
          type="button"
          onClick={onOpenPreferences}
          aria-label={t('nav.preferencesAria')}
          title={t('nav.preferences')}
          className="relative inline-flex h-11 min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2 text-[13px] font-semibold text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98]"
        >
          <SlidersHorizontal className="h-[16px] w-[16px] shrink-0 text-muted" aria-hidden="true" />
          <span className="hidden min-[440px]:inline">{t('nav.preferencesShort')}</span>
          {hasCustomPreferences && (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent max-[439px]:absolute max-[439px]:right-2 max-[439px]:top-2"
              aria-hidden="true"
            />
          )}
        </button>

        <span className="h-4 w-px bg-line" aria-hidden="true" />

        <button
          type="button"
          onClick={onOpenTutorial}
          aria-label={t('nav.tutorialAria')}
          title={t('nav.tutorialFull')}
          className="inline-flex h-11 min-w-[44px] items-center justify-center gap-1.5 rounded-full px-2 text-[13px] font-semibold text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98]"
        >
          <BookOpen className="h-[16px] w-[16px] shrink-0 text-muted" aria-hidden="true" />
          <span className="hidden min-[520px]:inline">{t('nav.tutorial')}</span>
        </button>

        <span className="h-4 w-px bg-line" aria-hidden="true" />

        <button
          type="button"
          onClick={onOpenReport}
          aria-label={t('routeDetail.reportMistake')}
          title={t('routeDetail.reportMistake')}
          className="inline-flex h-11 min-w-[44px] items-center justify-center rounded-full px-2 text-ink transition-colors duration-150 hover:bg-surface/80 active:scale-[0.98]"
        >
          <Flag className="h-[15px] w-[15px] shrink-0 text-muted" aria-hidden="true" />
        </button>
      </nav>
    );
  }

  return (
    <nav
      aria-label={t('nav.menu')}
      className="flex items-center gap-1.5 rounded-[14px] border border-line bg-card/95 p-1.5 backdrop-blur-md"
      style={{ boxShadow: 'var(--shadow-float)' }}
    >
      {/* EN / ID segmented switch */}
      <div
        role="group"
        aria-label={t('nav.languageToggle')}
        className="flex items-center rounded-[10px] bg-surface/80 p-0.5"
      >
        <button
          type="button"
          aria-pressed={lang === 'en'}
          aria-label={t('nav.switchToEn')}
          onClick={() => onChangeLang('en')}
          className={`inline-flex h-8 min-w-[36px] items-center justify-center rounded-[8px] px-2 text-[12px] font-bold tracking-tight transition-colors duration-150 ${
            lang === 'en'
              ? 'bg-ink text-card'
              : 'text-muted hover:text-ink'
          }`}
        >
          {t('nav.languageEn')}
        </button>
        <button
          type="button"
          aria-pressed={lang === 'id'}
          aria-label={t('nav.switchToId')}
          onClick={() => onChangeLang('id')}
          className={`inline-flex h-8 min-w-[36px] items-center justify-center rounded-[8px] px-2 text-[12px] font-bold tracking-tight transition-colors duration-150 ${
            lang === 'id'
              ? 'bg-ink text-card'
              : 'text-muted hover:text-ink'
          }`}
        >
          {t('nav.languageId')}
        </button>
      </div>

      <span className="mx-0.5 h-5 w-px bg-line" aria-hidden="true" />

      <button
        type="button"
        onClick={onOpenPreferences}
        aria-label={t('nav.preferencesAria')}
        className="relative inline-flex h-9 items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-semibold text-ink transition-all duration-150 hover:-translate-y-px hover:bg-surface active:translate-y-px active:scale-[0.985]"
      >
        <SlidersHorizontal className="h-4 w-4 text-muted" aria-hidden="true" />
        <span>{t('nav.preferences')}</span>
        {hasCustomPreferences && (
          <span
            className="h-1.5 w-1.5 rounded-full bg-accent"
            aria-hidden="true"
          />
        )}
      </button>

      <button
        type="button"
        onClick={onOpenTutorial}
        aria-label={t('nav.tutorialAria')}
        className="inline-flex h-9 items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-semibold text-ink transition-all duration-150 hover:-translate-y-px hover:bg-surface active:translate-y-px active:scale-[0.985]"
      >
        <BookOpen className="h-4 w-4 text-muted" aria-hidden="true" />
        <span>{t('nav.tutorialFull')}</span>
      </button>

      <span className="mx-0.5 h-5 w-px bg-line" aria-hidden="true" />

      <button
        type="button"
        onClick={onOpenReport}
        aria-label={t('routeDetail.reportMistake')}
        title={t('routeDetail.reportMistake')}
        className="inline-flex h-9 w-9 items-center justify-center rounded-[10px] text-ink transition-all duration-150 hover:-translate-y-px hover:bg-surface active:translate-y-px active:scale-[0.985]"
      >
        <Flag className="h-4 w-4 text-muted" aria-hidden="true" />
      </button>
    </nav>
  );
}
