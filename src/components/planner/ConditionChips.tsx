import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import { Briefcase, CloudRain, Info, Users, Zap } from 'lucide-react';
import type { ConditionId } from '../../types';

const CONDITIONS: {
  id: ConditionId;
  Icon: typeof CloudRain;
}[] = [
  { id: 'raining', Icon: CloudRain },
  { id: 'heavyBags', Icon: Briefcase },
  { id: 'inHurry', Icon: Zap },
  { id: 'avoidCrowds', Icon: Users },
];

export interface ConditionChipsProps {
  active: ConditionId[];
  onToggle: (id: ConditionId) => void;
  onClear?: () => void;
  layout?: 'wrap' | 'scroll';
  showHeader?: boolean;
}

export function ConditionChips({
  active,
  onToggle,
  onClear,
  layout = 'wrap',
  showHeader = false,
}: ConditionChipsProps) {
  const { t } = useTranslation();
  const activeSet = new Set(active);
  const showCrowdNote = activeSet.has('avoidCrowds');

  return (
    <div className="flex flex-col gap-2">
      {showHeader && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted">
            {t('conditions.sectionTitle')}
          </span>
          {active.length > 0 && onClear && (
            <button
              type="button"
              onClick={onClear}
              className="text-[12px] font-semibold text-accent underline-offset-2 hover:underline"
            >
              {t('conditions.clearAll')}
            </button>
          )}
        </div>
      )}

      <div className={layout === 'scroll' ? 'relative -mx-1' : undefined}>
        <div
          role="group"
          aria-label={t('conditions.sectionTitle')}
          className={
            layout === 'scroll'
              ? 'no-scrollbar flex items-center gap-1.5 overflow-x-auto px-1 pr-6 pb-0.5'
              : 'flex flex-wrap items-center gap-1.5'
          }
        >
          {CONDITIONS.map(({ id, Icon }) => {
            const isSelected = activeSet.has(id);
            return (
              <motion.button
                key={id}
                type="button"
                aria-pressed={isSelected}
                title={t(`conditions.${id}.hint`)}
                whileTap={{ scale: 0.965 }}
                transition={{ duration: 0.09, ease: [0.2, 0.8, 0.2, 1] }}
                onClick={() => onToggle(id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-semibold tracking-tight transition-colors duration-150 min-h-[44px] lg:min-h-[34px] lg:px-3 lg:text-[12.5px] ${
                  isSelected
                    ? 'border-ink bg-ink text-card hover:bg-ink/92'
                    : 'border-line bg-card text-ink hover:border-line-strong hover:bg-surface/60'
                }`}
              >
                <Icon
                  className={`h-3.5 w-3.5 shrink-0 ${isSelected ? 'text-card' : 'text-muted'}`}
                  aria-hidden="true"
                />
                <span>{t(`conditions.${id}.label`)}</span>
              </motion.button>
            );
          })}
        </div>
        {layout === 'scroll' && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute bottom-0 right-0 top-0 w-7 bg-gradient-to-l from-card via-card/75 to-transparent"
          />
        )}
      </div>

      {showCrowdNote && (
        <div className="flex items-start gap-2 rounded-[10px] border border-line bg-paper px-2.5 py-2 text-[12px] leading-snug text-muted">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span>{t('conditions.avoidCrowdsNote')}</span>
        </div>
      )}
    </div>
  );
}
