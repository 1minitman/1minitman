import { cn } from '@1minitman/ui-web';
import { Link, useLocation } from '@tanstack/react-router';
import { t, type MessageKey } from '../lib/i18n';

// The tabs across A19's ledger (MOD-10-ADM-01, P-0888): subscriptions, transactions and invoices,
// all under billing.read; its waiting payments (P-1311); and its operations (P-0911): drift,
// webhooks, reconciliation.
const TABS: {
  to:
    | '/revenue/subscriptions'
    | '/revenue/transactions'
    | '/revenue/invoices'
    | '/revenue/pending'
    | '/revenue/drift'
    | '/revenue/webhooks'
    | '/revenue/reconciliation';
  label: MessageKey;
}[] = [
  { to: '/revenue/subscriptions', label: 'admin.billing.subscriptions' },
  { to: '/revenue/transactions', label: 'admin.billing.transactions' },
  { to: '/revenue/invoices', label: 'admin.billing.invoices' },
  { to: '/revenue/pending', label: 'admin.billing.pending' },
  { to: '/revenue/drift', label: 'admin.billing.drift' },
  { to: '/revenue/webhooks', label: 'admin.billing.webhooks' },
  { to: '/revenue/reconciliation', label: 'admin.billing.reconciliation' },
];

export const LedgerTabs = () => {
  const path = useLocation({ select: (location) => location.pathname });
  return (
    <nav
      aria-label={t('admin.billing.tabs_label')}
      className="mb-6 border-b border-border"
      data-testid="billing.tabs"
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
