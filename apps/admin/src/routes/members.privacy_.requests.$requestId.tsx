import { Button, EmptyState, SlaTimer, StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDay, formatDayTime } from '../auth/format';
import { t, type MessageKey } from '../lib/i18n';
import { formatBytes } from '../lib/privacy-reads';
import {
  OPEN_REQUEST_STATUSES,
  REQUEST_DUE_SOON_MS,
  requestActions,
  requestKindLabel,
  requestSla,
  requestSourceLabel,
  requestStatusBadge,
  type PrivacyRequest,
} from '../lib/privacy-requests';
import { ApiError } from '../lib/problem';
import { adminName } from '../lib/rbac';
import { ReasonDialog, WorkDialog } from '../privacy/request-dialogs';
import {
  evidenceQuery,
  requestQuery,
  useRequestWrites,
  type Evidence,
} from '../privacy/request-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// A36's request page (P-1452, TRX-1227; [ADM A36]; MOD-16 rules 21, 22, 29, 30): one privacy
// request with every field, its due timer while open, the requester (the member, or the address
// masked, with an audited reveal to an admin who also holds `users.pii.read`), its evidence files
// (each opened with a reason, as a 5-minute link), and the work: move it on, notes, identity
// (rule 22), complete (a note), reject (a reason) and withdraw (the requester's reason). Evidence
// upload, birth-date rectification and starting an export are P-1458.

export const Route = createFileRoute('/members/privacy_/requests/$requestId')({
  component: RequestPage,
});

const PII_PERMISSION = 'users.pii.read';

function RequestPage() {
  const { requestId } = Route.useParams();
  const query = useQuery(requestQuery(requestId));
  const crumbs = [
    ...breadcrumbsFor('/members/privacy'),
    { label: t('admin.privacy.tab_requests'), to: '/members/privacy?tab=requests' },
  ];
  if (query.isPending) return <Loading />;
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.problem.status === 404) {
      return (
        <>
          <PageHeader title={t('admin.privacy.request_not_found')} crumbs={crumbs} />
          <div data-testid="request.not_found">
            <EmptyState title={t('admin.privacy.request_not_found')} />
          </div>
        </>
      );
    }
    return (
      <LoadFailed
        title={t('admin.privacy.request_load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return <RequestView request={query.data} crumbs={crumbs} />;
}

type Opening =
  | { kind: 'none' }
  | { kind: 'work' }
  | { kind: 'complete' }
  | { kind: 'reject' }
  | { kind: 'withdraw' }
  | { kind: 'reveal' }
  | { kind: 'evidence'; id: string };

function RequestView({
  request,
  crumbs,
}: {
  request: PrivacyRequest;
  crumbs: ReturnType<typeof breadcrumbsFor>;
}) {
  const { names } = useAdminNames();
  const { holds } = useHolds();
  const writes = useRequestWrites(request.id);
  const [opening, setOpening] = useState<Opening>({ kind: 'none' });
  const [revealed, setRevealed] = useState<{ email: string | null; until: number }>();
  const [link, setLink] = useState<{ id: string; url: string }>();
  const actions = requestActions(request);
  const badge = requestStatusBadge(request.status);
  const close = () => setOpening({ kind: 'none' });

  // The address is masked again at `reveal_until`.
  useEffect(() => {
    if (!revealed) return;
    const left = revealed.until - Date.now();
    const timer = setTimeout(() => setRevealed(undefined), Math.max(left, 0));
    return () => clearTimeout(timer);
  }, [revealed]);

  return (
    <>
      <PageHeader
        title={t('admin.privacy.request_title', { ref: request.public_ref })}
        crumbs={crumbs}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="request.actions">
        <span data-testid="request.status">
          <StatusBadge tone={badge.tone} form={badge.form}>
            {badge.label}
          </StatusBadge>
        </span>
        {OPEN_REQUEST_STATUSES.includes(request.status) ? (
          <span data-testid="request.due">
            <SlaTimer
              dueAt={new Date(request.due_at)}
              formatLabel={requestSla}
              dueSoonMs={REQUEST_DUE_SOON_MS}
            />
          </span>
        ) : null}
        {actions.work ? (
          <Button
            size="compact"
            variant="secondary"
            onClick={() => setOpening({ kind: 'work' })}
            data-testid="request.work_open"
          >
            {t('admin.privacy.request_work')}
          </Button>
        ) : null}
        {actions.complete ? (
          <Button
            size="compact"
            disabled={actions.completeNeedsIdentity}
            onClick={() => setOpening({ kind: 'complete' })}
            data-testid="request.complete_open"
          >
            {t('admin.privacy.request_complete')}
          </Button>
        ) : null}
        {actions.reject ? (
          <Button
            size="compact"
            variant="secondary"
            onClick={() => setOpening({ kind: 'reject' })}
            data-testid="request.reject_open"
          >
            {t('admin.privacy.request_reject')}
          </Button>
        ) : null}
        {actions.withdraw ? (
          <Button
            size="compact"
            variant="secondary"
            onClick={() => setOpening({ kind: 'withdraw' })}
            data-testid="request.withdraw_open"
          >
            {t('admin.privacy.request_withdraw')}
          </Button>
        ) : null}
      </div>
      {actions.completeNeedsIdentity ? (
        <p className="mb-4 text-body-sm" data-testid="request.identity_needed">
          {t('admin.privacy.request_identity_needed')}
        </p>
      ) : null}
      {request.kind === 'erase_sensitive' && actions.work ? (
        <p className="mb-4 text-body-sm" data-testid="request.sensitive_note">
          {t('admin.privacy.request_sensitive_note')}
        </p>
      ) : null}
      <dl
        className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-[max-content_1fr]"
        data-testid="request.fields"
      >
        <Row label={t('admin.privacy.requests_column_kind')}>{requestKindLabel(request.kind)}</Row>
        {request.field ? (
          <Row label={t('admin.privacy.requests_column_field')}>
            <span className="font-mono">{request.field}</span>
          </Row>
        ) : null}
        <Row label={t('admin.privacy.requests_column_source')}>
          {requestSourceLabel(request.source)}
        </Row>
        <Row label={t('admin.privacy.request_member')}>
          {request.user_id ? (
            <Link
              to="/members/$memberId"
              params={{ memberId: request.user_id }}
              className="font-mono underline"
              data-testid="request.member"
            >
              {request.user_id}
            </Link>
          ) : (
            <span className="text-fg-2">—</span>
          )}
        </Row>
        <Row label={t('admin.privacy.request_contact')}>
          {request.contact_email ? (
            <span className="flex flex-wrap items-center gap-2">
              <span className="break-all" data-testid="request.contact">
                {revealed ? (revealed.email ?? '—') : request.contact_email}
              </span>
              {!revealed && holds(PII_PERMISSION) ? (
                <Button
                  size="compact"
                  variant="secondary"
                  onClick={() => setOpening({ kind: 'reveal' })}
                  data-testid="request.reveal_open"
                >
                  {t('admin.privacy.request_reveal')}
                </Button>
              ) : null}
            </span>
          ) : (
            <span className="text-fg-2">—</span>
          )}
        </Row>
        <Row label={t('admin.privacy.requests_column_created')}>
          {formatDayTime(request.created_at)}
        </Row>
        <Row label={t('admin.privacy.requests_column_due')}>{formatDayTime(request.due_at)}</Row>
        <Row label={t('admin.privacy.request_identity')}>
          <span data-testid="request.identity_at">
            {request.identity_verified_at
              ? formatDayTime(request.identity_verified_at)
              : request.source === 'app'
                ? t('admin.privacy.request_identity_app')
                : t('admin.privacy.request_identity_not_yet')}
          </span>
        </Row>
        <Row label={t('admin.privacy.requests_column_handled_by')}>
          {request.handled_by ? (
            adminName(request.handled_by, names)
          ) : (
            <span className="text-fg-2">{t('admin.privacy.requests_unassigned')}</span>
          )}
        </Row>
        <Row label={t('admin.privacy.request_notes')}>
          <span className="whitespace-pre-wrap" data-testid="request.notes_text">
            {request.notes ?? '—'}
          </span>
        </Row>
        {request.completed_at ? (
          <Row label={t('admin.privacy.request_closed_at')}>
            {formatDayTime(request.completed_at)}
          </Row>
        ) : null}
        {request.rejection_reason ? (
          <Row label={t('admin.privacy.request_rejection_reason')}>
            <span className="whitespace-pre-wrap" data-testid="request.rejection_reason">
              {request.rejection_reason}
            </span>
          </Row>
        ) : null}
        {request.deletion_id ? (
          <Row label={t('admin.privacy.request_deletion')}>
            <Link
              to="/members/privacy"
              search={{ tab: 'deletions' }}
              className="underline"
              data-testid="request.deletion"
            >
              {t('admin.privacy.request_deletion_link')}
            </Link>
          </Row>
        ) : null}
      </dl>
      <EvidenceList
        requestId={request.id}
        link={link}
        onOpen={(id) => {
          setLink(undefined);
          setOpening({ kind: 'evidence', id });
        }}
      />
      {opening.kind === 'work' ? (
        <WorkDialog
          request={request}
          offerIdentity={actions.identity}
          busy={writes.busy}
          onClose={close}
          onSend={(body) => writes.write('work', t('admin.privacy.request_work'), body)}
          onDone={close}
        />
      ) : null}
      {opening.kind === 'complete' ? (
        <ReasonDialog
          title={t('admin.privacy.request_complete_title', { ref: request.public_ref })}
          explain={
            request.kind === 'erase_account' && request.user_id
              ? t('admin.privacy.request_complete_erase')
              : t('admin.privacy.request_complete_explain')
          }
          label={t('admin.privacy.request_complete_note')}
          send={t('admin.privacy.request_complete')}
          busy={writes.busy}
          onClose={close}
          onSend={(note) => writes.write('complete', t('admin.privacy.request_complete'), { note })}
          onDone={close}
          testId="request.complete_dialog"
        />
      ) : null}
      {opening.kind === 'reject' ? (
        <ReasonDialog
          title={t('admin.privacy.request_reject_title', { ref: request.public_ref })}
          explain={t('admin.privacy.request_reject_explain')}
          label={t('admin.privacy.reason')}
          send={t('admin.privacy.request_reject')}
          destructive
          busy={writes.busy}
          onClose={close}
          onSend={(reason) => writes.write('reject', t('admin.privacy.request_reject'), { reason })}
          onDone={close}
          testId="request.reject_dialog"
        />
      ) : null}
      {opening.kind === 'withdraw' ? (
        <ReasonDialog
          title={t('admin.privacy.request_withdraw_title', { ref: request.public_ref })}
          explain={t('admin.privacy.request_withdraw_explain')}
          label={t('admin.privacy.request_withdraw_reason')}
          send={t('admin.privacy.request_withdraw')}
          busy={writes.busy}
          onClose={close}
          onSend={(reason) =>
            writes.write('withdraw', t('admin.privacy.request_withdraw'), { reason })
          }
          onDone={close}
          testId="request.withdraw_dialog"
        />
      ) : null}
      {opening.kind === 'reveal' ? (
        <ReasonDialog
          title={t('admin.privacy.request_reveal_title')}
          explain={t('admin.privacy.request_reveal_explain')}
          label={t('admin.privacy.reason')}
          send={t('admin.privacy.request_reveal')}
          busy={writes.busy}
          onClose={close}
          onSend={(reason) => writes.reveal(t('admin.privacy.request_reveal'), reason)}
          onDone={(value) => {
            close();
            setRevealed({ email: value.contact_email, until: Date.parse(value.reveal_until) });
          }}
          testId="request.reveal_dialog"
        />
      ) : null}
      {opening.kind === 'evidence' ? (
        <ReasonDialog
          title={t('admin.privacy.evidence_open_title')}
          explain={t('admin.privacy.evidence_open_explain')}
          label={t('admin.privacy.reason')}
          send={t('admin.privacy.evidence_open')}
          busy={writes.busy}
          onClose={close}
          onSend={(reason) =>
            writes.viewEvidence(t('admin.privacy.evidence_open'), opening.id, reason)
          }
          onDone={(value) => {
            const id = opening.id;
            close();
            setLink({ id, url: value.url });
          }}
          testId="request.evidence_dialog"
        />
      ) : null}
    </>
  );
}

function EvidenceList({
  requestId,
  link,
  onOpen,
}: {
  requestId: string;
  link: { id: string; url: string } | undefined;
  onOpen: (id: string) => void;
}) {
  const query = useQuery(evidenceQuery(requestId));
  const items = query.data ?? [];
  return (
    <section className="mt-6 flex flex-col gap-2" aria-labelledby="evidence-heading">
      <h2 id="evidence-heading" className="text-heading-sm font-bold">
        {t('admin.privacy.evidence_title')}
      </h2>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.privacy.evidence_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : items.length === 0 ? (
        <p className="text-body-sm text-fg-2" data-testid="evidence.empty">
          {t('admin.privacy.evidence_none')}
        </p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="evidence.list">
          {items.map((item) => (
            <EvidenceRow
              key={item.id}
              item={item}
              link={link?.id === item.id ? link.url : undefined}
              onOpen={() => onOpen(item.id)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function EvidenceRow({
  item,
  link,
  onOpen,
}: {
  item: Evidence;
  link: string | undefined;
  onOpen: () => void;
}) {
  return (
    <li
      className="flex flex-wrap items-center gap-3 rounded-md border border-line p-3"
      data-testid="evidence.item"
    >
      <span className="font-mono text-body-sm">{item.mime_type}</span>
      <span className="text-body-sm tabular-nums">{formatBytes(item.bytes)}</span>
      <span className="text-body-sm">{formatDay(item.created_at)}</span>
      <span className="text-body-sm" data-testid="evidence.status">
        {t(`admin.privacy.evidence_status_${item.status}` as MessageKey)}
      </span>
      {item.listed ? (
        <StatusBadge tone="info">{t('admin.privacy.evidence_listed')}</StatusBadge>
      ) : null}
      {item.status === 'active' ? (
        link ? (
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            className="text-body-sm font-bold underline"
            data-testid="evidence.link"
          >
            {t('admin.privacy.evidence_link')}
          </a>
        ) : (
          <Button size="compact" variant="secondary" onClick={onOpen} data-testid="evidence.open">
            {t('admin.privacy.evidence_open')}
          </Button>
        )
      ) : null}
    </li>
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
