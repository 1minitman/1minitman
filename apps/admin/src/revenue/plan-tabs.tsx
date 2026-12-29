import { cn } from '@1minitman/ui-web';
import { Link, useLocation } from '@tanstack/react-router';
import { t, type MessageKey } from '../lib/i18n';

// The tabs across A21 (MOD-10-ADM-03, P-1209): plans, prices and the entitlement matrix, all under
// billing.read. Trials join them in their own pull request.
const TABS: {
  to: '/revenue/plans' | '/revenue/prices' | '/revenue/entitlements';
  label: MessageKey;
}[] = [
  { to: '/revenue/plans', label: 'admin.plans.tab_plans' },
  { to: '/revenue/prices', label: 'admin.plans.tab_prices' },
  { to: '/revenue/entitlements', label: 'admin.plans.tab_entitlements' },
];

export const PlanTabs = () => {
  const path = useLocation({ select: (location) => location.pathname });
  return (
    <nav
      aria-label={t('admin.plans.tabs_label')}
      className="mb-6 border-b border-border"
      data-testid="plans.tabs"
    >
      <ul className="-mb-px flex flex-wrap gap-1">
        {TABS.map((tab) => {
          const current = path === tab.to || path.startsWith(`${tab.to}/`);
          return (
            <li key={tab.to}>
              <Link
                to={tab.to}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'inline-flex min-h-11 items-center border-b-2 px-3 text-body-sm font-semibold',
                  current
                    ? 'border-fg font-extrabold text-fg'
                    : 'border-transparent text-fg-2 hover:text-fg',
                )}
              >
                {t(tab.label)}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
};
