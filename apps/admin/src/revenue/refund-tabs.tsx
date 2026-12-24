import { cn } from '@1minitman/ui-web';
import { Link, useLocation } from '@tanstack/react-router';
import { t, type MessageKey } from '../lib/i18n';

// The tabs across A20 (MOD-10-ADM-02, P-0890): refunds and disputes, both under billing.read.
const TABS: { to: '/revenue/refunds' | '/revenue/disputes'; label: MessageKey }[] = [
  { to: '/revenue/refunds', label: 'admin.billing.refunds' },
  { to: '/revenue/disputes', label: 'admin.billing.disputes' },
];

export const RefundTabs = () => {
  const path = useLocation({ select: (location) => location.pathname });
  return (
    <nav
      aria-label={t('admin.billing.refund_tabs_label')}
      className="mb-6 border-b border-border"
      data-testid="refunds.tabs"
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
