import {
  Button,
  Checkbox,
  Field,
  Notice,
  Select,
  TextArea,
  TextInput,
  useGroupError,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useHolds } from '../access/rbac-queries';
import { ErrorSummary, LoadFailed, Loading, SentNotices, useSent } from '../access/rbac-ui';
import { isStepUpCancelled } from '../auth/step-up';
import { usd, type AdminTransactionDetail } from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import { problemMessage, problemOf } from '../lib/problem';
import { needsRenewalCheck } from '../lib/pending';
import { LIMITS } from '../lib/rbac';
import {
  amountError,
  centsOf,
  newRefundSearch,
  REFUND_REASONS,
  refundability,
  type RefundReason,
} from '../lib/refunds';
import { useValidSearch } from '../lib/route-search';
import { transactionQuery1 } from '../revenue/billing-queries';
import { MemberCell, Money, providerLabel } from '../revenue/ledger-cells';
import { refundReasonLabel } from '../revenue/refund-cells';
import { useRequestRefund } from '../revenue/refund-queries';
import { RefundTabs } from '../revenue/refund-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A20 `/revenue/refunds/new?transaction_id=` (MOD-10-ADM-02, P-0890; TRX-665), for
// `billing.refund`: a refund of one payment, never more than was paid less the refunds already
// asked for or made (rule 15), with a reason from the API's own list, what happens to a plan
// ("End the plan now" or "Keep until period end"; a Black Badge has none), and the admin's note.
// Every admin refund waits for a second admin's approval (rule 14; OD-05), so the page says it is
// sent for approval, not refunded. Apple refunds App Store purchases (rule 13; OD-04): the form is
// not offered, and the page says the member asks Apple. P-1311 (TRX-1085; P-1301): a payment kept
// as `renewal_unmatched` may be the member's real renewal, so its refund also needs the admin's
// tick that the plan was checked (`confirm_unmatched_renewal`), never in place of the refund
// reason; a 409 `renewal_unmatched_review` on a payment that became one after the page loaded
// shows the same tick.

export const Route = createFileRoute('/revenue/refunds/new')({
  validateSearch: newRefundSearch,
  component: NewRefund,
});

const WHY: Record<'app_store' | 'provider' | 'kind' | 'status' | 'nothing_left', MessageKey> = {
  app_store: 'admin.billing.refund_app_store',
  provider: 'admin.billing.refund_provider',
  kind: 'admin.billing.refund_not_kind',
  status: 'admin.billing.refund_not_status',
  nothing_left: 'admin.billing.refund_nothing_left',
};

function NewRefund() {
  const search = useValidSearch(Route);
  const { holds } = useHolds();
  const id = search.transaction_id;
  const query = useQuery({ ...transactionQuery1(id ?? ''), enabled: id !== undefined });
  const title = t('admin.billing.refund_new');
  const header = <PageHeader title={title} crumbs={breadcrumbsFor('/revenue/refunds')} />;

  const body = (() => {
    if (!holds('billing.refund')) {
      return <Notice tone="info" title={t('admin.billing.refund_not_yours')} />;
    }
    if (!id) {
      return (
        <div data-testid="refund.choose">
          <Notice tone="info" title={t('admin.billing.refund_choose')}>
            <Link to="/revenue/transactions" className="underline">
              {t('admin.billing.transactions')}
            </Link>
          </Notice>
        </div>
      );
    }
    if (query.isPending) return <Loading />;
    if (query.isError) {
      return (
        <LoadFailed
          title={t('admin.billing.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      );
    }
    const can = refundability(query.data);
    if (!can.ok && can.why === 'app_store') {
      return (
        <div data-testid="refund.app_store">
          <Notice tone="info" title={t('admin.billing.refund_app_store')}>
            {t('admin.billing.refund_app_store_body')}
          </Notice>
        </div>
      );
    }
    if (!can.ok) {
      return (
        <div data-testid="refund.not_refundable">
          <Notice tone="warning" title={t(WHY[can.why])} />
        </div>
      );
    }
    return (
      <RefundForm detail={query.data} remainder={can.remainder} subscription={can.subscription} />
    );
  })();

  return (
    <>
      {header}
      <RefundTabs />
      {body}
    </>
  );
}

function RefundForm({
  detail,
  remainder,
  subscription,
}: {
  detail: AdminTransactionDetail;
  remainder: number;
  subscription: boolean;
}) {
  const tx = detail.transaction;
  const [amount, setAmount] = useState((remainder / 100).toFixed(2));
  const [refundReason, setRefundReason] = useState<RefundReason | ''>('');
  const [access, setAccess] = useState<'keep_until_period_end' | 'revoke_now' | ''>('');
  const [note, setNote] = useState('');
  const [shown, setShown] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [renewalCheck, setRenewalCheck] = useState(needsRenewalCheck(tx.failure_code));
  const [checked, setChecked] = useState(false);
  const { sent, add } = useSent();
  const request = useRequestRefund();

  const errors = {
    amount: amountError(amount, remainder),
    reason: refundReason === '' ? ('admin.billing.refund_reason_required' as const) : undefined,
    access:
      subscription && access === '' ? ('admin.billing.refund_access_required' as const) : undefined,
    checked:
      renewalCheck && !checked
        ? ('admin.billing.refund_renewal_check_required' as const)
        : undefined,
    note:
      note.trim().length < LIMITS.reason.min || note.trim().length > LIMITS.reason.max
        ? ('admin.billing.reason_error' as const)
        : undefined,
  };
  const ok = !errors.amount && !errors.reason && !errors.access && !errors.checked && !errors.note;
  const shownError = (key: keyof typeof errors) =>
    shown && errors[key] ? { error: t(errors[key]) } : {};
  // P-1079 (TRX-855): a refused send lists what to fix and moves focus to that list, and the
  // plan choice's error is tied to its group, so the refusal is never silent.
  const { focusInvalid } = useInvalidSubmit();
  const accessError = shown && errors.access ? t(errors.access) : undefined;
  const accessGroup = useGroupError(accessError);
  const summary = shown
    ? (
        [
          ['amount', 'refund-amount'],
          ['reason', 'refund-reason'],
          ['access', 'refund-access'],
          ['checked', 'refund-renewal-check'],
          ['note', 'refund-note'],
        ] as const
      ).flatMap(([key, id]) => {
        const error = errors[key];
        return error ? [{ id, message: t(error) }] : [];
      })
    : [];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    setFailure(undefined);
    if (!ok || refundReason === '') {
      focusInvalid();
      return;
    }
    void request
      .run({
        transaction_id: tx.id,
        amount_usd_cents: centsOf(amount) ?? 0,
        refund_reason: refundReason,
        access_action: subscription
          ? (access as 'keep_until_period_end' | 'revoke_now')
          : 'not_applicable',
        reason: note.trim(),
        ...(renewalCheck ? { confirm_unmatched_renewal: true } : {}),
      })
      .then((accepted) => {
        add([accepted]);
        // P-1014: the request is sent for approval (202). The form starts empty, so a second press
        // cannot send the same refund again; another refund is typed afresh.
        setAmount('');
        setRefundReason('');
        setAccess('');
        setNote('');
        setChecked(false);
        setShown(false);
      })
      .catch((error: unknown) => {
        if (isStepUpCancelled(error)) return;
        const problem = problemOf(error);
        // The payment became an unmatched renewal after the page loaded: ask for the tick.
        if (problem.reason === 'renewal_unmatched_review' && !renewalCheck) {
          setRenewalCheck(true);
          setChecked(false);
        }
        setFailure(problemMessage(problem));
      });
  };

  return (
    <>
      <SentNotices sent={sent} />
      <section
        aria-label={t('admin.billing.refund_payment')}
        className="mb-6 rounded-md border border-border p-4"
        data-testid="refund.payment"
      >
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-fg-2">{t('admin.billing.column_member')}</dt>
          <dd>
            <MemberCell userId={tx.user_id} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_product')}</dt>
          <dd className="font-mono">{tx.product}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_provider')}</dt>
          <dd>{providerLabel(tx.provider)}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_amount')}</dt>
          <dd>
            <Money cents={tx.amount_usd_cents} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.refund_remainder')}</dt>
          <dd data-testid="refund.remainder">
            <Money cents={remainder} />
          </dd>
        </dl>
      </section>
      <p className="mb-4 text-body-sm text-fg-2" data-testid="refund.four_eyes">
        {t('admin.billing.refund_four_eyes')}
      </p>
      <form noValidate onSubmit={submit} className="grid max-w-xl gap-4" data-testid="refund.form">
        <ErrorSummary errors={summary} focused />
        <Field
          id="refund-amount"
          label={t('admin.billing.refund_amount')}
          hint={t('admin.billing.refund_amount_hint', { max: usd(remainder) })}
          required
          {...shownError('amount')}
        >
          {(control) => (
            <TextInput
              {...control}
              inputMode="decimal"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              data-testid="refund.amount"
            />
          )}
        </Field>
        <Field
          id="refund-reason"
          label={t('admin.billing.refund_reason')}
          required
          {...shownError('reason')}
        >
          {(control) => (
            <Select
              {...control}
              value={refundReason}
              onChange={(event) => setRefundReason(event.target.value as RefundReason | '')}
              data-testid="refund.reason"
            >
              <option value="">{t('admin.billing.refund_reason_choose')}</option>
              {REFUND_REASONS.map((value) => (
                <option key={value} value={value}>
                  {refundReasonLabel(value)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {subscription ? (
          <fieldset className="grid gap-2" {...accessGroup.group} data-testid="refund.access">
            <legend className="mb-1 text-body-sm font-bold">
              {t('admin.billing.refund_access')}
            </legend>
            {(['revoke_now', 'keep_until_period_end'] as const).map((value, index) => (
              <label key={value} className="inline-flex min-h-11 items-center gap-2 text-body-sm">
                <input
                  type="radio"
                  // The error summary links to the first choice.
                  id={index === 0 ? 'refund-access' : undefined}
                  name="refund-access"
                  value={value}
                  checked={access === value}
                  onChange={() => setAccess(value)}
                  className="size-5"
                  data-testid={`refund.access_${value}`}
                />
                {t(`admin.billing.refund_access_${value}` as MessageKey)}
              </label>
            ))}
            {accessError ? (
              <p id={accessGroup.errorId} className="text-body-sm text-error">
                {accessError}
              </p>
            ) : null}
          </fieldset>
        ) : null}
        {renewalCheck ? (
          <fieldset
            className="grid gap-2 rounded-md border border-border p-4"
            data-testid="refund.renewal_check"
          >
            <legend className="px-1 text-body-sm font-bold">
              {t('admin.billing.refund_renewal_check_title')}
            </legend>
            <p className="text-body-sm text-fg-2">
              {t('admin.billing.refund_renewal_check_body')}{' '}
              <Link
                to="/revenue/transactions/$transactionId"
                params={{ transactionId: tx.id }}
                className="underline"
                data-testid="refund.renewal_investigate"
              >
                {t('admin.billing.pending_investigate')}
              </Link>
            </p>
            <label className="inline-flex min-h-11 items-center gap-2 text-body-sm">
              <Checkbox
                id="refund-renewal-check"
                checked={checked}
                onChange={(event) => setChecked(event.target.checked)}
                aria-invalid={shown && errors.checked ? true : undefined}
                data-testid="refund.renewal_confirm"
              />
              {t('admin.billing.refund_renewal_check_label')}
            </label>
            {shown && errors.checked ? (
              <p className="text-body-sm text-error">{t(errors.checked)}</p>
            ) : null}
          </fieldset>
        ) : null}
        <Field
          id="refund-note"
          label={t('admin.billing.reason')}
          hint={t('admin.billing.reason_hint')}
          required
          counter={{ value: note, max: LIMITS.reason.max }}
          {...shownError('note')}
        >
          {(control) => (
            <TextArea
              {...control}
              rows={3}
              value={note}
              maxLength={LIMITS.reason.max}
              onChange={(event) => setNote(event.target.value)}
              data-testid="refund.note"
            />
          )}
        </Field>
        {failure ? (
          <div data-testid="refund.refusal">
            <Notice tone="error" title={failure} />
          </div>
        ) : null}
        <div>
          <Button type="submit" loading={request.busy} data-testid="refund.send">
            {t('admin.billing.refund_send')}
          </Button>
        </div>
      </form>
    </>
  );
}
