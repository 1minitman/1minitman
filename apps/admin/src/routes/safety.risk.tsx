import { EmptyState, SegmentedControl } from '@1minitman/ui-web';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { SentNotices, type SentRequest } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { useValidSearch } from '../lib/route-search';
import { currentTab, riskSearch, riskTabsFor, tabSearch, type RiskSearch } from '../lib/risk';
import { BlocksTab, CrossBorderTab, WindowFilters } from '../safety/risk-counts';
import { riskTabLabel } from '../safety/risk-labels';
import { LinksTab } from '../safety/risk-links';
import { DevicesTab, IpsTab } from '../safety/risk-network';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A17 `/safety/risk` (MOD-09-ADM-03 part c, P-0795; coordinator, 22 Dec 2026): cross-
// border risk, block analytics and a member's related accounts (`cases.read`), and device and IP
// reputation (`network.read`, held globally). The page opens for either permission and shows the
// tabs the admin holds. The URL keeps the tab, the window, the country and the member, never an
// IP address (Q5).

export const Route = createFileRoute('/safety/risk')({
  validateSearch: riskSearch,
  component: Risk,
});

function Risk() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const { holds } = useHolds();
  const tabs = riskTabsFor(holds);
  const tab = currentTab(search, tabs);
  const [sent, setSent] = useState<SentRequest[]>([]);
  const go = (next: RiskSearch) =>
    void navigate({ search: riskSearch({ ...next }), replace: true });

  return (
    <>
      <PageHeader
        title={t('admin.risk.title')}
        description={t('admin.risk.description')}
        crumbs={breadcrumbsFor('/safety/risk')}
      />
      {tab === undefined ? (
        <div data-testid="risk.no_tabs">
          <EmptyState title={t('admin.risk.no_tabs')} />
        </div>
      ) : (
        <>
          <div className="mb-4">
            <SegmentedControl
              label={t('admin.risk.tabs_label')}
              options={tabs.map((value) => ({ value, label: riskTabLabel(value) }))}
              value={tab}
              onChange={(value) => go(tabSearch(search, value, tabs))}
            />
          </div>
          <SentNotices sent={sent} />
          {tab === 'cross_border' || tab === 'blocks' ? (
            <WindowFilters search={search} onChange={go} />
          ) : null}
          {tab === 'cross_border' ? <CrossBorderTab search={search} /> : null}
          {tab === 'blocks' ? <BlocksTab search={search} /> : null}
          {tab === 'links' ? (
            <LinksTab
              key={search.user ?? ''}
              user={search.user}
              canReview={holds('cases.claim')}
              onUser={(user) => go({ ...search, tab: 'links', user })}
            />
          ) : null}
          {tab === 'devices' ? (
            <DevicesTab
              canBan={holds('users.ban')}
              onSent={(request) => setSent((list) => [request, ...list])}
            />
          ) : null}
          {tab === 'ips' ? <IpsTab /> : null}
        </>
      )}
    </>
  );
}
