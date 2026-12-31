import {
  Button,
  Field,
  Notice,
  Select,
  TextArea,
  TextInput,
  useInvalidSubmit,
  useToast,
} from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { MyExports } from '../access/audit-export';
import { ExportOutcome, refusalText, useMadeExport, useStartExport } from '../access/export-job';
import { useHolds } from '../access/rbac-queries';
import { SentNotices, useSent } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { exportReasonError } from '../lib/audit-export';
import { useDisplayZone } from '../lib/display-zone';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { MAX_DAYS, reportSearch, spanDays } from '../lib/revenue-report';
import { LEDGER_EXPORT_MODULE, REVENUE_EXPORT_MODULE } from '../revenue/report-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A23 `/revenue/reports/exports` (MOD-10-ADM-04, P-0889; TRX-664): the revenue export
// (`analytics.export`; aggregates only, no member rows, queued at once: AD-06) and A19's ledger
// export (`billing.export`; transactions, subscriptions or invoices by user id; member-level, so
// it is sent for a second `billing.export` holder's approval, as the members export is: no
// approver is named, every admin who can approve sees it). Each takes a range of at most 366
// days and a reason, through "Confirm it's you"; the admin's own exports of each module are
// listed with Download when ready.

export const Route = createFileRoute('/revenue/reports/exports')({
  component: ReportExports,
});

const LEDGER_KINDS = ['transactions', 'subscriptions', 'invoices'] as const;
type LedgerKind = (typeof LEDGER_KINDS)[number];

/** The range's error, if any: both days, in order, not in the future, at most 366 days. */
const rangeError = (from: string, to: string, today: string): MessageKey | undefined => {
  if (!from || !to) return 'admin.billing.export_range_required';
  if (from > to) return 'admin.billing.export_range_order';
  if (to > today) return 'admin.billing.export_range_future';
  if (spanDays(from, to) > MAX_DAYS) return 'admin.billing.export_range_long';
  return undefined;
};

function ReportExports() {
  const { holds } = useHolds();
  // P-1348: the console's display zone (admin.display_timezone), else the browser's.
  const { zone } = useDisplayZone();
  const canRevenue = holds('analytics.export');
  const canLedger = holds('billing.export');
  return (
    <>
      <PageHeader
        title={t('admin.billing.report_exports')}
        crumbs={breadcrumbsFor('/revenue/reports')}
      />
      {!canRevenue && !canLedger ? (
        <div data-testid="exports.none">
          <Notice tone="info" title={t('admin.billing.export_none')} />
        </div>
      ) : null}
      {canRevenue ? <RevenueExport /> : null}
      {canRevenue ? (
        <MyExports timeZone={zone} module={REVENUE_EXPORT_MODULE} testId="exports.revenue_mine" />
      ) : null}
      {canLedger ? <LedgerExport /> : null}
      {canLedger ? (
        <MyExports timeZone={zone} module={LEDGER_EXPORT_MODULE} testId="exports.ledger_mine" />
      ) : null}
    </>
  );
}

const today = () => new Date().toISOString().slice(0, 10);

function Range({
  prefix,
  from,
  to,
  setFrom,
  setTo,
  error,
}: {
  prefix: string;
  from: string;
  to: string;
  setFrom: (value: string) => void;
  setTo: (value: string) => void;
  error: MessageKey | undefined;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field
        id={`${prefix}-from`}
        label={t('admin.billing.report_from')}
        required
        {...(error ? { error: t(error) } : {})}
      >
        {(control) => (
          <TextInput
            {...control}
            type="date"
            value={from}
            max={today()}
            onChange={(event) => setFrom(event.target.value)}
            data-testid={`${prefix}.from`}
          />
        )}
      </Field>
      <Field id={`${prefix}-to`} label={t('admin.billing.report_to')} required>
        {(control) => (
          <TextInput
            {...control}
            type="date"
            value={to}
            max={today()}
            onChange={(event) => setTo(event.target.value)}
            data-testid={`${prefix}.to`}
          />
        )}
      </Field>
    </div>
  );
}

function Reason({
  prefix,
  value,
  onChange,
  error,
}: {
  prefix: string;
  value: string;
  onChange: (value: string) => void;
  error: MessageKey | undefined;
}) {
  return (
    <Field
      id={`${prefix}-reason`}
      label={t('admin.audit_export.reason')}
      requirement={t('admin.audit_export.required')}
      required
      counter={{ value, max: LIMITS.reason.max }}
      {...(error ? { error: t(error) } : {})}
    >
      {(control) => (
        <TextArea
          {...control}
          rows={3}
          value={value}
          maxLength={LIMITS.reason.max}
          onChange={(event) => onChange(event.target.value)}
          data-testid={`${prefix}.reason`}
        />
      )}
    </Field>
  );
}

function RevenueExport() {
  const initial = reportSearch({}, new Date());
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [sandbox, setSandbox] = useState(false);
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ range?: MessageKey; reason?: MessageKey }>({});
  const start = useStartExport({
    module: REVENUE_EXPORT_MODULE,
    action: t('admin.billing.export_revenue_action'),
    send: (
      body: { from: string; to: string; include_sandbox: boolean; format: 'csv'; reason: string },
      header,
    ) => call(api.POST('/admin/v1/reports/revenue/exports', { params: { header }, body })),
  });
  const made = useMadeExport(REVENUE_EXPORT_MODULE, start.data);
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = { range: rangeError(from, to, today()), reason: exportReasonError(reason) };
    setErrors(found);
    if (found.range || found.reason) {
      focusInvalid();
      return;
    }
    start.mutate({ from, to, include_sandbox: sandbox, format: 'csv', reason: reason.trim() });
  };
  const failure = start.isError && !isStepUpCancelled(start.error) ? start.error : undefined;
  return (
    <section
      aria-labelledby="exports-revenue"
      className="mb-8 rounded-md border border-border p-4"
      data-testid="exports.revenue"
    >
      <h2 id="exports-revenue" className="mb-1 text-heading-sm font-bold">
        {t('admin.billing.export_revenue_title')}
      </h2>
      <p className="mb-4 text-body-sm text-fg-2">{t('admin.billing.export_revenue_body')}</p>
      {made ? (
        <ExportOutcome item={made} module={REVENUE_EXPORT_MODULE} testId="exports.revenue" />
      ) : (
        <form noValidate onSubmit={submit} className="grid gap-4">
          <Range
            prefix="exports.revenue"
            from={from}
            to={to}
            setFrom={setFrom}
            setTo={setTo}
            error={errors.range}
          />
          <label className="inline-flex min-h-11 items-center gap-2 text-body-sm font-bold">
            <input
              type="checkbox"
              checked={sandbox}
              onChange={(event) => setSandbox(event.target.checked)}
              className="size-5"
              data-testid="exports.revenue.sandbox"
            />
            {t('admin.billing.report_include_sandbox')}
          </label>
          <Reason
            prefix="exports.revenue"
            value={reason}
            onChange={setReason}
            error={errors.reason}
          />
          <p className="text-body-sm text-fg-2">{t('admin.audit_export.recorded')}</p>
          {failure ? (
            <div data-testid="exports.revenue.refusal">
              <Notice tone="error" title={refusalText(failure)} />
            </div>
          ) : null}
          <div>
            <Button type="submit" disabled={start.isPending} data-testid="exports.revenue.start">
              {t('admin.audit_export.start')}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

function LedgerExport() {
  const initial = reportSearch({}, new Date());
  const [kind, setKind] = useState<LedgerKind>('transactions');
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ range?: MessageKey; reason?: MessageKey }>({});
  const toast = useToast();
  const stepUp = useStepUp();
  const key = useActionKey();
  const { sent, add } = useSent();
  const send = useMutation({
    mutationFn: (body: {
      kind: LedgerKind;
      from: string;
      to: string;
      format: 'csv';
      reason: string;
    }) =>
      stepUp.run(
        () =>
          key.run(body, (header) =>
            call(api.POST('/admin/v1/billing/exports', { params: { header }, body })),
          ),
        t('admin.billing.export_ledger_action'),
      ),
  });
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = { range: rangeError(from, to, today()), reason: exportReasonError(reason) };
    setErrors(found);
    if (found.range || found.reason) {
      focusInvalid();
      return;
    }
    send.mutate(
      { kind, from, to, format: 'csv', reason: reason.trim() },
      {
        onSuccess: (accepted) => {
          add([accepted]);
          setReason('');
        },
        onError: (error) => {
          if (isStepUpCancelled(error)) return;
          toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
        },
      },
    );
  };
  return (
    <section
      aria-labelledby="exports-ledger"
      className="mb-8 rounded-md border border-border p-4"
      data-testid="exports.ledger"
    >
      <h2 id="exports-ledger" className="mb-1 text-heading-sm font-bold">
        {t('admin.billing.export_ledger_title')}
      </h2>
      <p className="mb-4 text-body-sm text-fg-2">{t('admin.billing.export_ledger_body')}</p>
      <SentNotices sent={sent} />
      <form noValidate onSubmit={submit} className="grid gap-4">
        <Field id="exports-ledger-kind" label={t('admin.billing.export_ledger_kind')} required>
          {(control) => (
            <Select
              {...control}
              value={kind}
              onChange={(event) => setKind(event.target.value as LedgerKind)}
              data-testid="exports.ledger.kind"
            >
              {LEDGER_KINDS.map((value) => (
                <option key={value} value={value}>
                  {t(`admin.billing.${value}` as MessageKey)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Range
          prefix="exports.ledger"
          from={from}
          to={to}
          setFrom={setFrom}
          setTo={setTo}
          error={errors.range}
        />
        <Reason prefix="exports.ledger" value={reason} onChange={setReason} error={errors.reason} />
        <div>
          <Button type="submit" disabled={send.isPending} data-testid="exports.ledger.send">
            {t('admin.billing.export_ledger_send')}
          </Button>
        </div>
      </form>
    </section>
  );
}
