import { cn } from '@1minitman/ui-web';
import { Link, useLocation } from '@tanstack/react-router';
import { useHolds } from './rbac-queries';
import { t, type MessageKey } from '../lib/i18n';

// The sub-tabs across the "Sessions & security" pages (boards A03b–A03g). Only the pages the
// console has are linked: Sessions (A03b) and Sign-in log (A03e). The network allow-list (A03c),
// trusted devices (A03d) and break-glass (A03g) pages are not built, so they are not offered.
const TABS: {
  to: '/access/sessions' | '/access/sign-in-log';
  label: MessageKey;
  permission: string | null;
}[] = [
  { to: '/access/sessions', label: 'admin.sessions.title', permission: null },
  { to: '/access/sign-in-log', label: 'admin.sign_in_log.title', permission: 'audit.read' },
];

/** The tabs this admin may open; nothing when only one would show. */
export const SecurityTabs = () => {
  const { holds } = useHolds();
  const path = useLocation({ select: (location) => location.pathname });
  const tabs = TABS.filter((tab) => tab.permission === null || holds(tab.permission));
  if (tabs.length < 2) return null;
  return (
    <nav
      aria-label={t('admin.sign_in_log.tabs_label')}
      className="mb-6 border-b border-border"
      data-testid="security.tabs"
    >
      <ul className="-mb-px flex flex-wrap gap-1">
        {tabs.map((tab) => {
          const current = path === tab.to;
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
