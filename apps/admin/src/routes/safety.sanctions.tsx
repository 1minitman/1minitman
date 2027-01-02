import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  SegmentedControl,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { LoadFailed, Loading, SentNotices, ViewRequest, type SentRequest } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useValidSearch } from '../lib/route-search';
import {
  SANCTIONS_TABS,
  isBundledKey,
  keyText,
  sanctionsSearch,
  type SanctionReason,
  type SanctionsTab,
} from '../lib/sanctions';
import { LadderEditor } from '../safety/ladder-editor';
import { ReasonForm } from '../safety/reason-editor';
import { categoryLabel } from '../safety/sanction-labels';
import { ladderQuery, reasonsQuery } from '../safety/sanction-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A16 `/safety/sanctions` (MOD-09-ADM-03 part b, P-0794; MOD-09 plan rules 26–27;
// coordinator, 22 Dec 2026): the sanctions ladder and the sanction reason codes, one tab each (the
// tab is in the URL). Both need sanctions.manage (the shell refuses the route without it), and
// every change is an approval request. P-1204 (GAP-MOD09-93): a reason code with a change waiting
// for approval says so and links to it instead of offering Edit; the page also lists what it
// sent, and the approval engine refuses a change that another one overtook.

export const Route = createFileRoute('/safety/sanctions')({
  validateSearch: sanctionsSearch,
  component: Sanctions,
});

const TAB_LABEL: Record<
  SanctionsTab,
  'admin.sanctions.tab_ladder' | 'admin.sanctions.tab_reasons'
> = {
  ladder: 'admin.sanctions.tab_ladder',
  reasons: 'admin.sanctions.tab_reasons',
};

function Sanctions() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const tab = search.tab ?? 'ladder';
  const [sent, setSent] = useState<SentRequest[]>([]);
  const onSent = (request: SentRequest) => setSent((list) => [request, ...list]);
  return (
    <>
      <PageHeader
        title={t('admin.sanctions.title')}
        description={t('admin.sanctions.description')}
        crumbs={breadcrumbsFor('/safety/sanctions')}
      />
      <div className="mb-4">
        <SegmentedControl
          label={t('admin.sanctions.tabs_label')}
          options={SANCTIONS_TABS.map((value) => ({ value, label: t(TAB_LABEL[value]) }))}
          value={tab}
          onChange={(value) =>
            void navigate({ search: sanctionsSearch({ tab: value }), replace: true })
          }
        />
      </div>
      <SentNotices sent={sent} />
      {sent.length > 0 ? (
        <p className="mb-4 text-body-sm text-fg-2" data-testid="sanctions.sent_note">
          {t('admin.sanctions.sent_note')}
        </p>
      ) : null}
      {tab === 'ladder' ? <LadderTab onSent={onSent} /> : <ReasonsTab onSent={onSent} />}
    </>
  );
}

function LadderTab({ onSent }: { onSent: (request: SentRequest) => void }) {
  const query = useQuery(ladderQuery());
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.sanctions.ladder_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const ladder = query.data;
  return (
    <LadderEditor
      key={ladder.version}
      ladder={ladder}
      onSent={onSent}
      onReload={() => void query.refetch()}
    />
  );
}

type Editing = { kind: 'none' } | { kind: 'new' } | { kind: 'change'; code: string };

function ReasonsTab({ onSent }: { onSent: (request: SentRequest) => void }) {
  const query = useQuery(reasonsQuery());
  const [editing, setEditing] = useState<Editing>({ kind: 'none' });
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.sanctions.reasons_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const reasons = query.data;
  const stored =
    editing.kind === 'change' ? reasons.find((row) => row.code === editing.code) : undefined;
  const words = (key: string | null, testId: string, unknownTestId: string) =>
    key === null ? (
      <span className="text-fg-2" data-testid={testId}>
        {t('admin.sanctions.no_message')}
      </span>
    ) : isBundledKey(key) ? (
      <span data-testid={testId}>
        {keyText(key)}
        <span className="block font-mono text-caption text-fg-2">{key}</span>
      </span>
    ) : (
      <span data-testid={unknownTestId}>
        <span className="font-mono">{key}</span>
        <span className="block">
          <StatusBadge tone="warning">{t('admin.sanctions.not_in_catalogue')}</StatusBadge>
        </span>
      </span>
    );
  const columns: DataTableColumn<SanctionReason>[] = [
    {
      id: 'code',
      header: t('admin.sanctions.code'),
      priority: true,
      cell: (row) => (
        <span className="font-mono font-bold" data-testid="reasons.code">
          {row.code}
        </span>
      ),
    },
    {
      id: 'category',
      header: t('admin.sanctions.category'),
      cell: (row) => <span data-testid="reasons.category">{categoryLabel(row.category)}</span>,
    },
    {
      id: 'label',
      header: t('admin.sanctions.label'),
      cell: (row) => words(row.label_key, 'reasons.label', 'reasons.label_unknown'),
    },
    {
      id: 'message',
      header: t('admin.sanctions.member_message'),
      cell: (row) => words(row.member_message_key, 'reasons.message', 'reasons.message_unknown'),
    },
    {
      // P-1484 (TRX-1259): a warning's own member text (P-1483); none, the general warning line.
      id: 'warning',
      header: t('admin.sanctions.member_warning'),
      cell: (row) => words(row.member_warning_key, 'reasons.warning', 'reasons.warning_unknown'),
    },
    {
      id: 'state',
      header: t('admin.sanctions.state'),
      cell: (row) => (
        <span className="flex flex-wrap gap-1">
          <span data-testid="reasons.active">
            <StatusBadge tone={row.is_active ? 'success' : 'neutral'}>
              {t(row.is_active ? 'admin.sanctions.active' : 'admin.sanctions.retired')}
            </StatusBadge>
          </span>
          {row.is_permanent ? (
            <span data-testid="reasons.permanent">
              <StatusBadge tone="info">{t('admin.sanctions.permanent')}</StatusBadge>
            </span>
          ) : null}
          {row.pending_approval_id ? (
            <span data-testid="reasons.waiting">
              <StatusBadge tone="warning">{t('admin.sanctions.reason_waiting')}</StatusBadge>
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'sort',
      header: t('admin.sanctions.sort'),
      cell: (row) => <span className="font-mono">{row.sort}</span>,
    },
  ];
  const sentAndClose = (request: SentRequest) => {
    setEditing({ kind: 'none' });
    onSent(request);
  };
  return (
    <div className="flex flex-col gap-4">
      <div>
        <Button
          size="compact"
          onClick={() => setEditing({ kind: 'new' })}
          disabled={editing.kind === 'new'}
          data-testid="reasons.new"
        >
          {t('admin.sanctions.new_reason')}
        </Button>
      </div>
      {editing.kind === 'new' ? (
        <Panel title={t('admin.sanctions.new_reason')} testId="reasons.new_panel">
          <ReasonForm
            reasons={reasons}
            onSent={sentAndClose}
            onReload={() => void query.refetch()}
            onCancel={() => setEditing({ kind: 'none' })}
          />
        </Panel>
      ) : null}
      {editing.kind === 'change' && stored ? (
        <Panel
          title={t('admin.sanctions.change_reason', { code: stored.code })}
          testId="reasons.change_panel"
        >
          <ReasonForm
            key={`${stored.code}:${stored.etag}`}
            stored={stored}
            reasons={reasons}
            onSent={sentAndClose}
            onReload={() => void query.refetch()}
            onCancel={() => setEditing({ kind: 'none' })}
          />
        </Panel>
      ) : null}
      {editing.kind === 'change' && !stored ? (
        <Notice live tone="warning" title={t('admin.sanctions.reason_gone')} />
      ) : null}
      {reasons.length === 0 ? (
        <div data-testid="reasons.empty">
          <EmptyState title={t('admin.sanctions.reasons_empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.sanctions.reasons_caption')}
          columns={columns}
          rows={reasons}
          getRowId={(row) => row.code}
          getRowLabel={(row) => row.code}
          rowActions={(row) =>
            row.pending_approval_id ? (
              <ViewRequest id={row.pending_approval_id} />
            ) : (
              <Button
                variant="ghost"
                size="compact"
                onClick={() => setEditing({ kind: 'change', code: row.code })}
                data-testid="reasons.edit"
              >
                {t('admin.sanctions.edit')}
              </Button>
            )
          }
          labels={dataTableLabels<SanctionReason>(reasons.length)}
          data-testid="reasons.table"
        />
      )}
    </div>
  );
}

function Panel({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      data-testid={testId}
    >
      <h2 className="text-heading-sm font-bold">{title}</h2>
      {children}
    </section>
  );
}
