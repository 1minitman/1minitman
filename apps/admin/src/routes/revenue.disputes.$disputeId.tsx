import { Button, Dialog, Field, Notice, TextArea, useInvalidSubmit } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { shortId } from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import {
  answerable,
  COMMENT_MAX,
  commentOk,
  factText,
  keptSections,
  type AdminDisputeDetail,
  type EvidenceSection,
} from '../lib/refunds';
import { DueCell } from '../revenue/dispute-due';
import { MemberCell, Money, StatusCell } from '../revenue/ledger-cells';
import { disputeQuery1, useDisputeAction } from '../revenue/refund-queries';
import { RefundTabs } from '../revenue/refund-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A20 `/revenue/disputes/:id` (MOD-10-ADM-02, P-0890; TRX-665; coordinator ruling (c)
// of 24 Dec 2026): a Flutterwave chargeback, its payment and deadline, and the answer. For
// `billing.disputes`, while it needs a response and is undecided: build (or rebuild) the
// evidence from what we hold (facts and counts only, P-0525), review each section and keep only
// what is needed (data minimisation), then decline with a comment to Flutterwave and the kept
// sections, or accept (the amount stays with the member). Each takes the admin's reason. The
// evidence PDF and its upload to Flutterwave follow (GAP-MOD10-81, GAP-MOD10-82). A lost dispute
// suggests a restriction for chargeback on the member (A11), never applied from here.

export const Route = createFileRoute('/revenue/disputes/$disputeId')({ component: DisputePage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

function DisputePage() {
  const { disputeId } = Route.useParams();
  const valid = UUID.test(disputeId);
  const query = useQuery({ ...disputeQuery1(disputeId), enabled: valid });
  const title = t('admin.billing.dispute');
  const header = <PageHeader title={title} crumbs={breadcrumbsFor('/revenue/refunds')} />;

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        {header}
        <div data-testid="dispute.not_found">
          <Notice tone="error" title={t('admin.billing.dispute_not_found')} />
        </div>
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        {header}
        <LoadFailed
          title={t('admin.billing.disputes_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  return (
    <>
      {header}
      <RefundTabs />
      <Dispute item={query.data} />
    </>
  );
}

function Dispute({ item }: { item: AdminDisputeDetail }) {
  const { holds } = useHolds();
  const open = answerable(item);
  const canAnswer = open && holds('billing.disputes');
  return (
    <>
      {open && item.overdue ? (
        <div className="mb-4" data-testid="dispute.overdue">
          <Notice tone="error" title={t('admin.billing.dispute_overdue')} />
        </div>
      ) : null}
      {item.status === 'lost' ? (
        <div className="mb-4" data-testid="dispute.lost">
          <Notice tone="warning" title={t('admin.billing.dispute_lost')}>
            <Link
              to="/members/$memberId"
              params={{ memberId: item.user_id }}
              className="underline"
              data-testid="dispute.restrict_link"
            >
              {t('admin.billing.dispute_restrict')}
            </Link>
          </Notice>
        </div>
      ) : null}
      <section
        aria-label={t('admin.billing.dispute')}
        className="mb-6 rounded-md border border-border p-4"
        data-testid="dispute.summary"
      >
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-fg-2">{t('admin.billing.dispute_reference')}</dt>
          <dd className="font-mono">{item.provider_dispute_id}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_member')}</dt>
          <dd>
            <MemberCell userId={item.user_id} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_amount')}</dt>
          <dd>
            <Money cents={item.amount_usd_cents} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.dispute_reason')}</dt>
          <dd className="font-mono">{item.reason}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_status')}</dt>
          <dd data-testid="dispute.status">
            <StatusCell status={item.status} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.dispute_evidence_due')}</dt>
          <dd>
            {item.evidence_due_by ? formatDayTime(item.evidence_due_by) : '—'}{' '}
            <DueCell item={item} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.dispute_decision')}</dt>
          <dd data-testid="dispute.decision">
            {item.decision
              ? t(`admin.billing.dispute_decision_${item.decision}` as MessageKey, {
                  by: item.decided_by ? shortId(item.decided_by) : '—',
                  at: item.decided_at ? formatDayTime(item.decided_at) : '—',
                })
              : '—'}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.dispute_submitted')}</dt>
          <dd>{item.evidence_submitted_at ? formatDayTime(item.evidence_submitted_at) : '—'}</dd>
          <dt className="text-fg-2">{t('admin.billing.dispute_closed')}</dt>
          <dd>{item.closed_at ? formatDayTime(item.closed_at) : '—'}</dd>
          <dt className="text-fg-2">{t('admin.billing.refund_payment')}</dt>
          <dd>
            <Link
              to="/revenue/transactions/$transactionId"
              params={{ transactionId: item.transaction_id }}
              className="font-mono underline"
              data-testid="dispute.payment_link"
            >
              {shortId(item.transaction_id)}
            </Link>{' '}
            <span className="text-fg-2">
              {item.transaction.product_code} · {item.transaction.kind} ·{' '}
              {item.transaction.occurred_at ? formatDayTime(item.transaction.occurred_at) : '—'}
            </span>
          </dd>
        </dl>
      </section>
      {canAnswer ? (
        // A rebuild brings new sections: the review starts again from what they include.
        <Answer
          key={item.evidence.map((section) => `${section.key}:${section.recorded}`).join(',')}
          item={item}
        />
      ) : null}
    </>
  );
}

function Answer({ item }: { item: AdminDisputeDetail }) {
  const action = useDisputeAction(item.id);
  const [kept, setKept] = useState<Set<string>>(
    () => new Set(item.evidence.filter((s) => s.recorded && s.included).map((s) => s.key)),
  );
  const [dialog, setDialog] = useState<'build' | 'accept' | null>(null);
  const [comment, setComment] = useState('');
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const built = item.evidence.length > 0;
  const toggle = (key: string, on: boolean) =>
    setKept((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  // P-1079 (TRX-855): a refused decline or confirm moves focus to the first field to fix.
  const { scopeRef: answerScope, focusInvalid: focusAnswer } = useInvalidSubmit<HTMLElement>();
  const decline = () => {
    setShown(true);
    if (!commentOk(comment) || !reasonOk(reason)) {
      focusAnswer();
      return;
    }
    void action.run({
      kind: 'decline',
      comment: comment.trim(),
      reason: reason.trim(),
      sections: keptSections(item.evidence, kept),
    });
  };

  return (
    <>
      <section aria-labelledby="dispute-evidence" className="mb-6" data-testid="dispute.evidence">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 id="dispute-evidence" className="text-heading-sm">
            {t('admin.billing.dispute_evidence')}
          </h2>
          <Button
            variant="secondary"
            size="compact"
            onClick={() => setDialog('build')}
            data-testid="dispute.build"
          >
            {t(built ? 'admin.billing.dispute_rebuild' : 'admin.billing.dispute_build')}
          </Button>
        </div>
        <p className="mb-3 text-body-sm text-fg-2">{t('admin.billing.dispute_evidence_intro')}</p>
        <div className="mb-3" data-testid="dispute.pdf_pending">
          <Notice tone="info" title={t('admin.billing.dispute_pdf_pending')} />
        </div>
        {built ? (
          <ul className="flex flex-col gap-3">
            {item.evidence.map((section) => (
              <Section
                key={section.key}
                section={section}
                kept={kept.has(section.key)}
                onToggle={(on) => toggle(section.key, on)}
              />
            ))}
          </ul>
        ) : (
          <p className="text-body-sm" data-testid="dispute.not_built">
            {t('admin.billing.dispute_not_built')}
          </p>
        )}
      </section>

      <section
        ref={answerScope}
        aria-labelledby="dispute-answer"
        className="rounded-md border border-border p-4"
        data-testid="dispute.answer"
      >
        <h2 id="dispute-answer" className="mb-3 text-heading-sm">
          {t('admin.billing.dispute_answer')}
        </h2>
        <div className="grid max-w-xl gap-4">
          <Field
            id="dispute-comment"
            label={t('admin.billing.dispute_comment')}
            hint={t('admin.billing.dispute_comment_hint')}
            required
            counter={{ value: comment, max: COMMENT_MAX }}
            {...(shown && !commentOk(comment)
              ? { error: t('admin.billing.dispute_comment_error') }
              : {})}
          >
            {(control) => (
              <TextArea
                {...control}
                rows={3}
                value={comment}
                maxLength={COMMENT_MAX}
                onChange={(event) => setComment(event.target.value)}
                data-testid="dispute.comment"
              />
            )}
          </Field>
          <Field
            id="dispute-reason"
            label={t('admin.billing.reason')}
            hint={t('admin.billing.reason_hint')}
            required
            counter={{ value: reason, max: LIMITS.reason.max }}
            {...(shown && !reasonOk(reason) ? { error: t('admin.billing.reason_error') } : {})}
          >
            {(control) => (
              <TextArea
                {...control}
                rows={2}
                value={reason}
                maxLength={LIMITS.reason.max}
                onChange={(event) => setReason(event.target.value)}
                data-testid="dispute.reason"
              />
            )}
          </Field>
          <p className="text-body-sm text-fg-2" data-testid="dispute.sending">
            {t('admin.billing.dispute_sending', {
              count: keptSections(item.evidence, kept).length,
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button loading={action.busy} onClick={decline} data-testid="dispute.decline">
              {t('admin.billing.dispute_decline')}
            </Button>
            <Button
              variant="destructive"
              disabled={action.busy}
              onClick={() => setDialog('accept')}
              data-testid="dispute.accept"
            >
              {t('admin.billing.dispute_accept')}
            </Button>
          </div>
        </div>
      </section>

      {dialog ? (
        <ReasonDialog
          kind={dialog}
          busy={action.busy}
          onClose={() => setDialog(null)}
          onConfirm={(text) => {
            void action.run({ kind: dialog, reason: text }).then((outcome) => {
              if (outcome === 'done' || outcome === 'refused') setDialog(null);
            });
          }}
        />
      ) : null}
    </>
  );
}

function Section({
  section,
  kept,
  onToggle,
}: {
  section: EvidenceSection;
  kept: boolean;
  onToggle: (on: boolean) => void;
}) {
  const facts = Object.entries(section.facts);
  const label = t(`admin.billing.evidence_${section.key}` as MessageKey);
  return (
    <li
      className="rounded-md border border-border p-3"
      data-testid={`dispute.section_${section.key}`}
    >
      <label className="mb-2 inline-flex min-h-11 items-center gap-2 font-bold">
        <input
          type="checkbox"
          checked={section.recorded && kept}
          disabled={!section.recorded}
          onChange={(event) => onToggle(event.target.checked)}
          className="size-5"
          data-testid={`dispute.keep_${section.key}`}
        />
        {label}
      </label>
      {!section.recorded ? (
        <p className="text-body-sm text-fg-2">{t('admin.billing.evidence_not_recorded')}</p>
      ) : facts.length === 0 ? (
        <p className="text-body-sm text-fg-2">{t('admin.billing.evidence_no_facts')}</p>
      ) : (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-body-sm">
          {facts.map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="font-mono text-fg-2">{name}</dt>
              <dd>{factText(value)}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  );
}

function ReasonDialog({
  kind,
  busy,
  onConfirm,
  onClose,
}: {
  kind: 'build' | 'accept';
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const { focusInvalid } = useInvalidSubmit();
  const label = t(
    kind === 'build' ? 'admin.billing.dispute_build' : 'admin.billing.dispute_accept',
  );
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={label}
      description={t(
        kind === 'build'
          ? 'admin.billing.dispute_build_explain'
          : 'admin.billing.dispute_accept_explain',
      )}
      closeLabel={t('admin.common.close')}
      data-testid="dispute.dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button
            loading={busy}
            variant={kind === 'accept' ? 'destructive' : 'primary'}
            data-testid="dispute.confirm"
            onClick={() => {
              setShown(true);
              if (reasonOk(reason)) onConfirm(reason.trim());
              else focusInvalid();
            }}
          >
            {label}
          </Button>
        </>
      }
    >
      <Field
        label={t('admin.billing.reason')}
        required
        hint={t('admin.billing.reason_hint')}
        error={shown && !reasonOk(reason) ? t('admin.billing.reason_error') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={2}
            value={reason}
            maxLength={LIMITS.reason.max}
            onChange={(event) => setReason(event.target.value)}
            data-testid="dispute.dialog_reason"
          />
        )}
      </Field>
    </Dialog>
  );
}
