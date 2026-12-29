import {
  Button,
  DataTable,
  EmptyState,
  Field,
  StatusBadge,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { isUuid, TRIAL_PAGE_SIZE, trialSearch, trialStatus, type AdminTrial } from '../lib/trials';
import { MemberCell, providerLabel } from '../revenue/ledger-cells';
import { trialListQuery } from '../revenue/plan-queries';
import { PlanTabs } from '../revenue/plan-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A21 `/revenue/trials` (MOD-10-ADM-03, P-1226; TRX-1000): the app's trials, newest
// first, a page at a time, for one member when `user_id` is set; each with its plan, provider,
// start and end, and where it stands in words. Read-only, under billing.read. A store trial that
// `billing.sync` flagged has no trial row: A19's subscriptions list it (P-1203), and the page
// links there.

export const Route = createFileRoute('/revenue/trials')({
  validateSearch: trialSearch,
  component: Trials,
});

function StatusCell({ trial }: { trial: AdminTrial }) {
  const status = trialStatus(trial);
  const text =
    status === 'converted'
      ? t('admin.plans.trial_converted', { at: formatDayTime(trial.converted_at ?? '') })
      : status === 'cancelled'
        ? t('admin.plans.trial_cancelled', { at: formatDayTime(trial.cancelled_at ?? '') })
        : t(`admin.plans.trial_${status}` as MessageKey);
  return (
    <span data-testid="trials.status">
      <StatusBadge form={status === 'active' ? 'solid' : 'soft'}>{text}</StatusBadge>
    </span>
  );
}

function Trials() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({ ...trialListQuery(search, cursor), placeholderData: keepPreviousData });
  const rows = query.data?.items ?? [];
  const page = query.data;
  const [member, setMember] = useState(search.user_id ?? '');
  const [memberError, setMemberError] = useState<string>();
  // P-1231 (TRX-1005): the field follows the URL. Back, Forward or a link that changes `user_id`
  // puts its value in the field and starts again at the first page (React's "adjust state when a
  // prop changes", during render).
  const [shownFor, setShownFor] = useState(search.user_id);
  if (shownFor !== search.user_id) {
    setShownFor(search.user_id);
    setMember(search.user_id ?? '');
    setMemberError(undefined);
    setCursors([]);
  }

  const filter = (userId: string | undefined) => {
    setCursors([]);
    setMemberError(undefined);
    void navigate({ search: userId ? { user_id: userId } : {}, replace: true });
  };
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const value = member.trim();
    if (value === '') return filter(undefined);
    if (!isUuid(value)) {
      setMemberError(t('admin.plans.trials_member_invalid'));
      return;
    }
    filter(value.toLowerCase());
  };

  const columns: DataTableColumn<AdminTrial>[] = [
    {
      id: 'member',
      header: t('admin.billing.column_member'),
      priority: true,
      cell: (item) => <MemberCell userId={item.user_id} />,
    },
    {
      id: 'plan',
      header: t('admin.billing.column_plan'),
      cell: (item) => t(`admin.billing.plan_${item.plan}` as MessageKey),
    },
    {
      id: 'provider',
      header: t('admin.billing.column_provider'),
      cell: (item) => providerLabel(item.provider),
    },
    {
      id: 'started',
      header: t('admin.plans.column_trial_started'),
      cell: (item) => formatDayTime(item.started_at),
    },
    {
      id: 'ends',
      header: t('admin.plans.column_trial_ends'),
      cell: (item) => formatDayTime(item.ends_at),
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      priority: true,
      cell: (item) => <StatusCell trial={item} />,
    },
    {
      id: 'subscription',
      header: t('admin.plans.column_subscription'),
      cell: (item) =>
        item.subscription_id ? (
          <Link
            to="/revenue/subscriptions/$subscriptionId"
            params={{ subscriptionId: item.subscription_id }}
            className="underline"
            data-testid="trials.subscription"
          >
            {t('admin.billing.open')}
          </Link>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.plans.trials_title')}
        description={t('admin.plans.trials_description')}
        crumbs={breadcrumbsFor('/revenue/trials')}
      />
      <PlanTabs />
      <p className="mb-4 text-body-sm text-fg-2" data-testid="trials.store_note">
        {t('admin.plans.trials_store_note')}{' '}
        <Link
          to="/revenue/subscriptions"
          search={{ trial_flag: 'any' }}
          className="underline"
          data-testid="trials.flagged_link"
        >
          {t('admin.plans.trials_flagged_link')}
        </Link>
      </p>
      <form noValidate onSubmit={apply} className="mb-4 flex flex-wrap items-end gap-2">
        <Field
          id="trials-member"
          label={t('admin.plans.trials_member')}
          hint={t('admin.plans.trials_member_hint')}
          error={memberError}
        >
          {(control) => (
            <TextInput
              {...control}
              value={member}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setMember(event.target.value)}
              frameClassName="w-96"
              data-testid="trials.member"
            />
          )}
        </Field>
        <Button type="submit" variant="secondary" data-testid="trials.apply">
          {t('admin.plans.trials_apply')}
        </Button>
        {search.user_id ? (
          <Button
            variant="ghost"
            onClick={() => {
              setMember('');
              filter(undefined);
            }}
            data-testid="trials.clear"
          >
            {t('admin.plans.trials_clear')}
          </Button>
        ) : null}
      </form>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.plans.trials_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="trials.empty">
          <EmptyState
            title={t(
              search.user_id ? 'admin.plans.trials_empty_member' : 'admin.plans.trials_empty',
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.plans.trials_caption')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.id}
          labels={dataTableLabels<AdminTrial>(TRIAL_PAGE_SIZE)}
          data-testid="trials.table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () =>
                    page.next_cursor && setCursors((list) => [...list, page.next_cursor!]),
                },
              }
            : {})}
        />
      )}
    </>
  );
}
