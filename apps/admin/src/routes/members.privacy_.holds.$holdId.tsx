import { Button, EmptyState, StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, SentNotices, ViewRequest, useSent } from '../access/rbac-ui';
import { formatDay, formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import {
  LEGAL_HOLDS_PERMISSION,
  holdActions,
  holdBadge,
  reviewOverdue,
  scopeLabel,
  type LegalHold,
} from '../lib/legal-holds';
import { ApiError } from '../lib/problem';
import { adminName } from '../lib/rbac';
import { ReleaseHoldDialog, ReviewDateDialog } from '../privacy/legal-hold-dialogs';
import { holdQuery } from '../privacy/legal-hold-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// A36's hold page (MOD-16-ADM-02, P-1376): every field of one hold, the reason in full, links to
// its placing or release request, and the two requests a hold takes: release (a live hold, or a
// waiting one whose placing request expired undecided) and a new review date (a live hold).

export const Route = createFileRoute('/members/privacy_/holds/$holdId')({
  component: HoldPage,
});

function HoldPage() {
  const { holdId } = Route.useParams();
  const { holds } = useHolds();
  const query = useQuery(holdQuery(holdId));
  const { sent, add } = useSent();
  const crumbs = [
    ...breadcrumbsFor('/members/privacy'),
    { label: t('admin.legal_holds.tab_holds'), to: '/members/privacy' },
  ];
  if (query.isPending) return <Loading />;
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.problem.status === 404) {
      return (
        <>
          <PageHeader title={t('admin.legal_holds.not_found')} crumbs={crumbs} />
          <div data-testid="hold.not_found">
            <EmptyState
              title={t('admin.legal_holds.not_found')}
              body={t('admin.legal_holds.not_found_body')}
            />
          </div>
        </>
      );
    }
    return (
      <LoadFailed
        title={t('admin.legal_holds.hold_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return (
    <HoldView
      hold={query.data}
      crumbs={crumbs}
      canManage={holds(LEGAL_HOLDS_PERMISSION)}
      sent={<SentNotices sent={sent} />}
      onSent={(request) => add([request])}
    />
  );
}

type Opening = 'none' | 'release' | 'review';

function HoldView({
  hold,
  crumbs,
  canManage,
  sent,
  onSent,
}: {
  hold: LegalHold;
  crumbs: ReturnType<typeof breadcrumbsFor>;
  canManage: boolean;
  sent: ReactNode;
  onSent: (request: { approval_id: string; expires_at: string }) => void;
}) {
  const { names } = useAdminNames();
  const [opening, setOpening] = useState<Opening>('none');
  const actions = holdActions(hold, canManage);
  const badge = holdBadge(hold);
  const done = (request: { approval_id: string; expires_at: string }) => {
    setOpening('none');
    onSent(request);
  };
  return (
    <>
      <PageHeader
        title={t('admin.legal_holds.hold_title', { ref: hold.public_ref })}
        crumbs={crumbs}
      />
      {sent}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span data-testid="hold.status">
          <StatusBadge
            {...(badge.tone ? { tone: badge.tone } : {})}
            {...(badge.form ? { form: badge.form } : {})}
          >
            {badge.label}
          </StatusBadge>
        </span>
        {reviewOverdue(hold) ? (
          <StatusBadge tone="warning">{t('admin.legal_holds.review_overdue')}</StatusBadge>
        ) : null}
        {actions.reviewDate ? (
          <Button
            size="compact"
            variant="secondary"
            onClick={() => setOpening('review')}
            data-testid="hold.review_open"
          >
            {t('admin.legal_holds.review_date_change')}
          </Button>
        ) : null}
        {actions.release ? (
          <Button
            size="compact"
            variant="destructive"
            onClick={() => setOpening('release')}
            data-testid="hold.release_open"
          >
            {t('admin.legal_holds.release')}
          </Button>
        ) : null}
      </div>
      {hold.status === 'pending_approval' && hold.approval_expired ? (
        <p className="mb-4 text-body-sm" data-testid="hold.expired_note">
          {t('admin.legal_holds.approval_expired_note')}
        </p>
      ) : null}
      <dl
        className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-[max-content_1fr]"
        data-testid="hold.fields"
      >
        <Row label={t('admin.legal_holds.column_scope')}>
          {scopeLabel(hold.scope_kind)}{' '}
          {hold.scope_kind === 'user' ? (
            <Link
              to="/members/$memberId"
              params={{ memberId: hold.scope_id }}
              className="font-mono underline"
              data-testid="hold.member_link"
            >
              {hold.scope_id}
            </Link>
          ) : (
            <span className="font-mono">{hold.scope_id}</span>
          )}
        </Row>
        <Row label={t('admin.legal_holds.reason')}>
          <span className="whitespace-pre-wrap" data-testid="hold.reason">
            {hold.reason}
          </span>
        </Row>
        <Row label={t('admin.legal_holds.reference')}>
          {hold.reference ?? <span className="text-fg-2">{t('admin.legal_holds.none')}</span>}
        </Row>
        <Row label={t('admin.legal_holds.column_requested_by')}>
          {adminName(hold.requested_by, names)}
        </Row>
        <Row label={t('admin.legal_holds.placed_at')}>{formatDayTime(hold.placed_at)}</Row>
        <Row label={t('admin.legal_holds.review_date')}>
          <span data-testid="hold.review_at">{formatDay(hold.review_at)}</span>
        </Row>
        {hold.released_at ? (
          <>
            <Row label={t('admin.legal_holds.released_at')}>{formatDayTime(hold.released_at)}</Row>
            <Row label={t('admin.legal_holds.released_by')}>
              {hold.released_by ? adminName(hold.released_by, names) : null}
            </Row>
            <Row label={t('admin.legal_holds.release_note')}>
              <span className="whitespace-pre-wrap" data-testid="hold.release_note_text">
                {hold.release_note ?? ''}
              </span>
            </Row>
          </>
        ) : null}
        {hold.approval_id ? (
          <Row label={t('admin.legal_holds.request')}>
            <ViewRequest id={hold.approval_id} />
          </Row>
        ) : null}
      </dl>
      {opening === 'release' ? (
        <ReleaseHoldDialog hold={hold} onClose={() => setOpening('none')} onSent={done} />
      ) : null}
      {opening === 'review' ? (
        <ReviewDateDialog hold={hold} onClose={() => setOpening('none')} onSent={done} />
      ) : null}
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="font-bold text-fg-2">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
