import {
  Button,
  JsonDiff,
  KeyValueList,
  Notice,
  StatusBadge,
  Timeline,
  type KeyValueItem,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { DecisionPanel } from '../access/approval-decision';
import { approvalQuery } from '../access/approval-queries';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  actionLabel,
  approvalChanges,
  changedSince,
  fieldLabel,
  stateNote,
  statusBadge,
  targetLabel,
  targetLink,
  type ApprovalDetail,
} from '../lib/approvals';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { adminName, hoursLeft, shortId } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A06 `/access/approvals/:id` (MOD-01-ADM-04a), boards A06b and A06c: what the
// request asks for, why, what it changes field by field (with "+" and "−" and words, never colour
// alone), whether the target changed since, and the audit rows that carry its id. With
// `MOD-01-ADM-04b`, "Your decision": approve, reject, retry, or cancel your own request.

export const Route = createFileRoute('/access/approvals/$approvalId')({
  component: ApprovalPage,
});

function ApprovalPage() {
  const { approvalId } = Route.useParams();
  const query = useQuery(approvalQuery(approvalId));
  const crumbs = accessCrumbs({ label: t('admin.approvals.title'), to: '/access/approvals' });

  if (query.isPending) {
    return (
      <>
        <PageHeader title={t('admin.approvals.title')} crumbs={crumbs} />
        <Loading />
      </>
    );
  }
  if (query.isError) {
    const missing = problemOf(query.error).status === 404;
    return (
      <>
        <PageHeader title={t('admin.approvals.title')} crumbs={crumbs} />
        {missing ? (
          <Notice tone="info" title={t('admin.approvals.not_found')} action={<BackLink />} />
        ) : (
          <LoadFailed
            title={t('admin.approvals.load_one_failed')}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        )}
      </>
    );
  }
  return <Request approval={query.data} crumbs={crumbs} />;
}

const BackLink = () => (
  <Button asChild variant="ghost" size="compact">
    <Link to="/access/approvals" data-testid="approval.back">
      {t('admin.approvals.back')}
    </Link>
  </Button>
);

function Request({
  approval,
  crumbs,
}: {
  approval: ApprovalDetail;
  crumbs: ReturnType<typeof accessCrumbs>;
}) {
  const { me } = useHolds();
  const { names } = useAdminNames();
  const title = actionLabel(approval.action);
  const badge = statusBadge(approval.status);
  const note = stateNote(approval, me?.admin.id);
  const open = approval.status === 'pending' || approval.status === 'failed';
  const changed = open ? changedSince(approval.payload.before, approval.current) : [];
  const link = targetLink(approval);
  const target = `${targetLabel(approval.target_type)}${
    approval.target_id ? ` ${shortId(approval.target_id)}` : ''
  }`;

  const facts: KeyValueItem[] = [
    { id: 'id', label: t('admin.approval.id'), value: approval.id, code: true },
    {
      id: 'target',
      label: t('admin.approvals.fact_target'),
      value: link ? (
        <Link {...link} className="underline" data-testid="approval.target">
          {target}
        </Link>
      ) : (
        target
      ),
    },
    {
      id: 'permission',
      label: t('admin.approvals.fact_permission'),
      value: approval.permission_key,
      code: true,
    },
    {
      id: 'approver',
      label: t('admin.approvals.fact_approver'),
      value: approval.approver_id
        ? adminName(approval.approver_id, names)
        : t('admin.approvals.fact_approver_any'),
    },
    approval.status === 'pending'
      ? {
          id: 'expires',
          label: t('admin.approvals.fact_expires'),
          value: `${t('admin.approval.expires_in_hours', {
            hours: hoursLeft(approval.expires_at),
          })} · ${formatDayTime(approval.expires_at)}`,
        }
      : {
          id: 'expires',
          label: t('admin.approvals.fact_expires'),
          value: formatDayTime(approval.expires_at),
        },
    ...(approval.decided_at
      ? [
          {
            id: 'decided',
            label: t('admin.approvals.fact_decided'),
            value: formatDayTime(approval.decided_at),
          },
        ]
      : []),
    ...(approval.decided_by
      ? [
          {
            id: 'decided-by',
            label: t('admin.approvals.fact_decided_by'),
            value: adminName(approval.decided_by, names),
          },
        ]
      : []),
    ...(approval.executed_at
      ? [
          {
            id: 'executed',
            label: t('admin.approvals.fact_executed'),
            value: formatDayTime(approval.executed_at),
          },
        ]
      : []),
    ...(approval.decision_note && approval.status !== 'rejected'
      ? [{ id: 'note', label: t('admin.approvals.fact_note'), value: approval.decision_note }]
      : []),
  ];

  return (
    <>
      <PageHeader
        title={title}
        description={t('admin.approvals.requested_by', {
          admin: adminName(approval.requested_by, names),
          time: formatDayTime(approval.requested_at),
        })}
        crumbs={[...crumbs, { label: title }]}
        actions={
          <span data-testid="approval.status">
            <StatusBadge
              {...(badge.tone ? { tone: badge.tone } : {})}
              {...(badge.form ? { form: badge.form } : {})}
            >
              {badge.label}
            </StatusBadge>
          </span>
        }
      />
      <div className="mb-4 flex flex-col gap-2">
        {note ? (
          <div data-testid="approval.note">
            <Notice live tone={note.tone} title={t(note.title)}>
              {note.body}
            </Notice>
          </div>
        ) : null}
        {changed.length > 0 ? (
          <div data-testid="approval.changed">
            <Notice tone="warning" title={t('admin.approvals.changed_title')}>
              {t('admin.approvals.changed_body', {
                fields: changed.map(fieldLabel).join(', '),
              })}
            </Notice>
          </div>
        ) : null}
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          <section aria-labelledby="approval-reason">
            <h2 id="approval-reason" className="mb-2 text-heading-sm font-bold">
              {t('admin.approvals.reason')}
            </h2>
            <p className="whitespace-pre-wrap" data-testid="approval.reason">
              {approval.reason}
            </p>
          </section>
          <section aria-labelledby="approval-changes" className="overflow-x-auto">
            <h2 id="approval-changes" className="mb-2 text-heading-sm font-bold">
              {t('admin.approvals.changes_title')}
            </h2>
            <JsonDiff
              rows={approvalChanges(approval.payload)}
              caption={t('admin.approvals.changes_caption')}
              labels={{
                field: t('admin.approvals.diff_field'),
                before: t('admin.approvals.diff_before'),
                after: t('admin.approvals.diff_after'),
                added: t('admin.approvals.diff_added'),
                removed: t('admin.approvals.diff_removed'),
                changed: t('admin.approvals.diff_changed'),
                unchanged: t('admin.approvals.diff_unchanged'),
                empty: t('admin.approvals.diff_empty'),
              }}
            />
          </section>
          <section aria-labelledby="approval-audit">
            <h2 id="approval-audit" className="mb-2 text-heading-sm font-bold">
              {t('admin.approvals.audit_title')}
            </h2>
            {approval.audit.length === 0 ? (
              <p className="text-fg-2">{t('admin.approvals.audit_empty')}</p>
            ) : (
              <Timeline
                label={t('admin.approvals.audit_title')}
                events={approval.audit.map((entry) => ({
                  id: entry.id,
                  title: <span className="font-mono text-caption">{entry.action}</span>,
                  ...(entry.admin_id ? { actor: adminName(entry.admin_id, names) } : {}),
                  time: formatDayTime(entry.created_at),
                  dateTime: entry.created_at,
                }))}
              />
            )}
          </section>
        </div>
        <div className="min-w-0">
          {/* Keyed by request: its idempotency keys never carry over to another one. */}
          <DecisionPanel key={approval.id} approval={approval} names={names} />
          <section aria-labelledby="approval-facts" data-testid="approval.facts">
            <h2 id="approval-facts" className="mb-2 text-heading-sm font-bold">
              {t('admin.approvals.facts_title')}
            </h2>
            <KeyValueList items={facts} />
            <div className="mt-4">
              <BackLink />
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
