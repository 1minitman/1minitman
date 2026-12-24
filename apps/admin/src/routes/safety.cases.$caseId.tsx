import { Button, Notice, StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { canDecide, type AdminCaseDetail } from '../lib/case-decide';
import { CLAIM_REASON_SUGGESTIONS, claimState, subjectOf } from '../lib/case-queue';
import { t, type MessageKey } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { ClaimReasonDialog } from '../review-queue/claim-dialog';
import { PriorityValue } from '../review-queue/priority-value';
import { SlaCell } from '../review-queue/sla-cell';
import { useCaseClaims, type ClaimAction } from '../safety/case-claims';
import { caseQuery1 } from '../safety/case-queries';
import { ChargebackBlock } from '../safety/chargeback-block';
import { CaseFlags, CaseRecord } from '../safety/case-record';
import { DecidePanel } from '../safety/decide-panel';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A14 `/safety/cases/:id` (MOD-09-ADM-01a, P-0788; MOD-09-ADM-01b, P-0789): the case
// a claim opens, with its kind, status, priority, SLA, subject and claim, Claim or Release; the
// decide panel on the reviewer's own claim; the subject's sanction history, the watchers, the age
// check and QA. Opening the case writes `member.view` for its subject (the API's).

export const Route = createFileRoute('/safety/cases/$caseId')({ component: CaseHeaderPage });

/** Why the decide panel is not shown. */
const whyNoDecision = (
  item: AdminCaseDetail,
  state: ReturnType<typeof claimState>,
  canClaim: boolean,
): MessageKey => {
  if (item.status === 'decided' || item.status === 'closed') return 'admin.case_decide.why_decided';
  if (item.pending_approval_id) return 'admin.case_decide.why_pending';
  if (!canClaim) return 'admin.case_decide.why_no_permission';
  if (state === 'mine') return 'admin.case_decide.why_waiting';
  if (state === 'unclaimed') return 'admin.case_decide.why_unclaimed';
  return 'admin.case_decide.why_others';
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function CaseHeaderPage() {
  const { caseId } = Route.useParams();
  const valid = UUID.test(caseId);
  const { me, holds } = useHolds();
  const query = useQuery({ ...caseQuery1(caseId), enabled: valid });
  const [pending, setPending] = useState<ClaimAction | undefined>();
  const claims = useCaseClaims(() => void query.refetch());
  // Trust & Safety › Cases › this case: the group and module crumbs as the shell builds them.
  const crumbs = (label: string) => [
    ...breadcrumbsFor('/safety/cases').map((crumb) =>
      crumb.to ? crumb : { ...crumb, to: '/safety/cases' },
    ),
    { label },
  ];

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={t('admin.cases.case')} crumbs={crumbs(t('admin.cases.case'))} />
        <div data-testid="cases.not_found">
          <Notice tone="error" title={t('admin.cases.not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader title={t('admin.cases.case')} crumbs={crumbs(t('admin.cases.case'))} />
        <LoadFailed
          title={t('admin.cases.case_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        <PageHeader title={t('admin.cases.case')} crumbs={crumbs(t('admin.cases.case'))} />
        <Loading />
      </>
    );
  }
  const item = query.data;
  const subject = subjectOf(item);
  const state = claimState(item, me?.admin.id);
  const canClaim = holds('cases.claim');
  const title = t(`admin.cases.kind_${item.kind}` as MessageKey);
  return (
    <>
      <PageHeader
        title={title}
        description={item.report ? item.report.public_ref : undefined}
        crumbs={crumbs(title)}
        actions={
          canClaim && state === 'unclaimed' ? (
            <Button onClick={() => setPending({ kind: 'claim', item })} data-testid="case.claim">
              {t('admin.cases.claim')}
            </Button>
          ) : canClaim && state === 'mine' ? (
            <Button
              variant="secondary"
              onClick={() => setPending({ kind: 'release', item })}
              data-testid="case.release"
            >
              {t('admin.cases.release')}
            </Button>
          ) : undefined
        }
      />
      <section
        aria-label={t('admin.cases.case')}
        className="rounded-md border border-border p-4 text-body-sm"
        data-testid="case.header"
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
          <dt className="text-fg-2">{t('admin.cases.column_status')}</dt>
          <dd>
            <StatusBadge tone={item.status === 'queued' ? 'neutral' : 'info'}>
              {t(`admin.cases.status_${item.status}` as MessageKey)}
            </StatusBadge>
            {item.pending_approval_id ? (
              <span className="ml-2" data-testid="cases.awaiting_approval">
                {t('admin.cases.awaiting_approval')}
              </span>
            ) : null}
          </dd>
          {item.report ? (
            <>
              <dt className="text-fg-2">{t('admin.reports.report')}</dt>
              <dd data-testid="case.report">
                {holds('reports.read') && item.source_table === 'reports' && item.source_id ? (
                  <Link
                    to="/safety/reports/$reportId"
                    params={{ reportId: item.source_id }}
                    className="font-mono underline"
                    data-testid="case.report_link"
                  >
                    {item.report.public_ref}
                  </Link>
                ) : (
                  <span className="font-mono">{item.report.public_ref}</span>
                )}
              </dd>
            </>
          ) : null}
          <dt className="text-fg-2">{t('admin.cases.column_priority')}</dt>
          <dd>
            <PriorityValue value={item.priority} testId="case.priority" />
          </dd>
          <dt className="text-fg-2">{t('admin.cases.column_sla')}</dt>
          <dd>
            {item.status === 'decided' || item.status === 'closed' ? (
              '—'
            ) : (
              <SlaCell dueAt={item.sla_due_at} overdue={item.overdue} />
            )}
          </dd>
          <dt className="text-fg-2">{t('admin.cases.column_subject')}</dt>
          <dd data-testid="case.subject">
            {subject.erased
              ? t('admin.cases.erased')
              : (subject.label ?? t('admin.cases.no_nickname'))}
            {subject.idLast8 ? <span className="ml-2 font-mono">…{subject.idLast8}</span> : null}
          </dd>
          <dt className="text-fg-2">{t('admin.cases.column_claimed')}</dt>
          <dd data-testid="case.claimed_by">
            {state === 'mine'
              ? t('admin.cases.claimed_by_you')
              : item.claimed_by
                ? item.claimed_by.display_name
                : t('admin.cases.unclaimed')}
          </dd>
          <dt className="text-fg-2">{t('admin.cases.column_age')}</dt>
          <dd>{formatDayTime(item.created_at)}</dd>
        </dl>
      </section>
      <CaseFlags item={item} />
      <ChargebackBlock item={item} />
      {canClaim && canDecide(item, me?.admin.id) ? (
        <DecidePanel key={item.id} item={item} />
      ) : (
        <p className="mt-3 text-body-sm text-fg-2" data-testid="case_decide.why_not">
          {t(whyNoDecision(item, state, canClaim))}
        </p>
      )}
      <CaseRecord item={item} />
      <ClaimReasonDialog
        key={pending ? pending.kind : 'none'}
        open={pending !== undefined}
        title={t(pending?.kind === 'release' ? 'admin.cases.release' : 'admin.cases.claim')}
        confirmLabel={t(pending?.kind === 'release' ? 'admin.cases.release' : 'admin.cases.claim')}
        suggestions={CLAIM_REASON_SUGGESTIONS}
        required={pending?.kind !== 'release'}
        busy={claims.busy}
        onConfirm={(reason) => {
          if (!pending) return;
          void claims.run(pending, reason).then((outcome) => {
            if (outcome !== 'cancelled') setPending(undefined);
          });
        }}
        onClose={() => setPending(undefined)}
      />
    </>
  );
}
