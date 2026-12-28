import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import { AlertCircle, Moon } from 'lucide-react';
import type { Lang, RouteOption, RouteResponse, RouteTier } from '../../types';
import { RouteCard } from './RouteCard';

const TIER_ORDER: RouteTier[] = ['best_match', 'close_alternative', 'fallback'];

export interface RouteListProps {
  response: RouteResponse;
  lang: Lang;
  selectedRouteId: string | null;
  onSelectRoute: (route: RouteOption) => void;
}

export function RouteList({
  response,
  lang,
  selectedRouteId,
  onSelectRoute,
}: RouteListProps) {
  const { t } = useTranslation();

  const grouped: Record<RouteTier, RouteOption[]> = {
    best_match: [],
    close_alternative: [],
    fallback: [],
  };

  for (const route of response.routes) {
    grouped[route.tier].push(route);
  }

  const noBestMatch = grouped.best_match.length === 0;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: [0.2, 0.8, 0.2, 1] }}
      className="flex flex-col gap-4"
    >
      {/* Late-night operating hours banner */}
      {response.isAfterHours && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-[12px] border border-danger/25 bg-danger-bg px-3 py-2.5 text-[12.5px] leading-snug text-danger"
        >
          <Moon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="flex flex-col gap-0.5">
            <div className="font-semibold">{t('routeDetail.afterHoursBannerTitle')}</div>
            <div className="text-[12px] text-danger/90">
              {t('routeDetail.afterHoursBannerBody')}
            </div>
          </div>
        </div>
      )}

      {/* Condition conflicts */}
      {response.conflictNotes.length > 0 && (
        <div
          role="status"
          className="flex flex-col gap-1.5 rounded-[12px] border border-warn/25 bg-warn-bg px-3 py-2.5 text-[12.5px] leading-snug text-warn"
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t('conditions.conflictTitle')}</span>
          </div>
          {response.conflictNotes.map((note, idx) => (
            <p key={idx} className="text-[12px] text-warn/95">
              {note[lang]}
            </p>
          ))}
        </div>
      )}

      {/* Honest fallback notice if strict rules produced 0 perfect matches */}
      {noBestMatch && response.routes.length > 0 && (
        <div className="rounded-[12px] border border-line bg-paper px-3 py-2.5 text-[12.5px] font-medium leading-snug text-ink">
          {t('tiers.noPerfectMatch')}
        </div>
      )}

      {/* Route count header */}
      <div className="flex items-center justify-between">
        <h2 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-muted">
          {t('tiers.routesFound', { count: response.routes.length })}
        </h2>
      </div>

      {/* Tier sections */}
      {TIER_ORDER.map((tier) => {
        const tierRoutes = grouped[tier];
        if (tierRoutes.length === 0) return null;

        return (
          <section key={tier} aria-labelledby={`tier-heading-${tier}`} className="flex flex-col gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center justify-between gap-2">
                <h3
                  id={`tier-heading-${tier}`}
                  className="text-[14px] font-bold tracking-[-0.01em] text-ink"
                >
                  {t(`tiers.${tier}.label`)}
                </h3>
                <span className="tabular-nums rounded-full bg-surface px-2 py-0.5 text-[11px] font-semibold text-muted">
                  {tierRoutes.length}
                </span>
              </div>
              <p className="text-[12px] leading-snug text-muted">
                {t(`tiers.${tier}.desc`)}
              </p>
            </div>

            <div className="flex flex-col gap-2">
              {tierRoutes.map((route) => (
                <RouteCard
                  key={route.id}
                  route={route}
                  lang={lang}
                  selected={selectedRouteId === route.id}
                  onSelect={onSelectRoute}
                />
              ))}
            </div>
          </section>
        );
      })}
    </motion.div>
  );
}
