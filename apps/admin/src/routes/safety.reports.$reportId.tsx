import {
  Button,
  Field,
  Notice,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState, type ReactNode, type Ref } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { CASE_PRIORITIES } from '../lib/case-queue';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import {
  memberLabel,
  reasonOk,
  RESOLVED_STATUSES,
  triageBody,
  type AdminReport,
  type TriageDraft,
} from '../lib/reports';
import { PriorityValue, priorityOption } from '../review-queue/priority-value';
import { SlaCell } from '../review-queue/sla-cell';
import { caseReasonsQuery } from '../safety/case-queries';
import { EvidenceLauncher } from '../safety/evidence-viewer';
import { useReportActions } from '../safety/report-actions';
import { reportStatusLabel } from '../safety/report-labels';
import { reportQuery1 } from '../safety/report-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A14 `/safety/reports/:id` (MOD-09-ADM-02, P-0791; MOD-09 plan §3.2, rules 16–18):
// one report by id, showing its reference (coordinator, 21 Dec 2026), with its case. Triage
// (severity, status, the case priority), resolve (actioned or dismissed with a resolution code,
// an active sanction reason; its duplicates close with it and the reporter gets N22) and mark as
// a duplicate of a primary found by reference: reports.action, each with the admin's reason. The
// frozen evidence opens through the viewer (conversations.read_reported).

export const Route = createFileRoute('/safety/reports/$reportId')({ component: ReportPage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ReportPage() {
  const { reportId } = Route.useParams();
  const valid = UUID.test(reportId);
  const { holds } = useHolds();
  const query = useQuery({ ...reportQuery1(reportId), enabled: valid });
  const crumbs = (label: string) => [
    ...breadcrumbsFor('/safety/reports').map((crumb) =>
      crumb.to ? crumb : { ...crumb, to: '/safety/reports' },
    ),
    { label },
  ];

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={t('admin.reports.report')} crumbs={crumbs(t('admin.reports.report'))} />
        <div data-testid="report.not_found">
          <Notice tone="error" title={t('admin.reports.not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader title={t('admin.reports.report')} crumbs={crumbs(t('admin.reports.report'))} />
        <LoadFailed
          title={t('admin.reports.report_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        <PageHeader title={t('admin.reports.report')} crumbs={crumbs(t('admin.reports.report'))} />
        <Loading />
      </>
    );
  }
  const report = query.data;
  const resolved = RESOLVED_STATUSES.has(report.status);
  const canAct = holds('reports.action');
  return (
    <>
      <PageHeader
        title={report.public_ref}
        description={report.reason_key}
        crumbs={crumbs(report.public_ref)}
      />
      <ReportDetails report={report} canOpenCase={holds('cases.read')} />
      {canAct && !resolved ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-3">
          <TriageForm
            key={report.updated_at}
            report={report}
            onReload={() => void query.refetch()}
          />
          <ResolveForm report={report} />
          <DuplicateForm report={report} />
        </div>
      ) : (
        <p className="mt-3 text-body-sm text-fg-2" data-testid="report.why_not">
          {t(resolved ? 'admin.reports.why_resolved' : 'admin.reports.why_read_only')}
        </p>
      )}
      {holds('conversations.read_reported') ? (
        <EvidenceLauncher key={report.id} source={{ kind: 'report', report }} />
      ) : (
        <p className="mt-3 text-body-sm text-fg-2" data-testid="evidence.no_permission">
          {t('admin.evidence.no_permission')}
        </p>
      )}
    </>
  );
}

function ReportDetails({ report, canOpenCase }: { report: AdminReport; canOpenCase: boolean }) {
  const erased = t('admin.cases.erased');
  const nobody = t('admin.reports.no_member');
  const yes = (value: boolean) => t(value ? 'admin.reports.yes' : 'admin.reports.no');
  return (
    <section
      aria-label={t('admin.reports.report')}
      className="rounded-md border border-border p-4 text-body-sm"
      data-testid="report.details"
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
        <dt className="text-fg-2">{t('admin.reports.column_status')}</dt>
        <dd data-testid="report.status">
          <StatusBadge tone={report.status === 'open' ? 'warning' : 'neutral'}>
            {reportStatusLabel(report.status)}
          </StatusBadge>
          {report.resolution_code ? (
            <span className="ml-2 font-mono">{report.resolution_code}</span>
          ) : null}
        </dd>
        <dt className="text-fg-2">{t('admin.reports.column_severity')}</dt>
        <dd>
          <PriorityValue value={report.severity} testId="report.severity" />
        </dd>
        <dt className="text-fg-2">{t('admin.reports.column_sla')}</dt>
        <dd>
          {report.resolved_at ? (
            t('admin.reports.resolved_at', { at: formatDayTime(report.resolved_at) })
          ) : (
            <SlaCell dueAt={report.sla_due_at} overdue={report.overdue} />
          )}
        </dd>
        <dt className="text-fg-2">{t('admin.reports.column_reported')}</dt>
        <dd data-testid="report.reported">{memberLabel(report.reported, erased, nobody)}</dd>
        <dt className="text-fg-2">{t('admin.reports.reporter')}</dt>
        <dd data-testid="report.reporter">{memberLabel(report.reporter, erased, nobody)}</dd>
        <dt className="text-fg-2">{t('admin.reports.subject')}</dt>
        <dd className="font-mono">{report.subject_type}</dd>
        <dt className="text-fg-2">{t('admin.reports.column_context')}</dt>
        <dd className="font-mono">{report.context}</dd>
        <dt className="text-fg-2">{t('admin.reports.human_within_1h')}</dt>
        <dd>{yes(report.human_within_1h)}</dd>
        <dt className="text-fg-2">{t('admin.reports.include_messages')}</dt>
        <dd>{yes(report.include_messages)}</dd>
        <dt className="text-fg-2">{t('admin.reports.also_blocked')}</dt>
        <dd>{yes(report.also_blocked)}</dd>
        <dt className="text-fg-2">{t('admin.reports.details')}</dt>
        <dd className="whitespace-pre-wrap" data-testid="report.details_text">
          {report.details ?? t('admin.reports.no_details')}
        </dd>
        <dt className="text-fg-2">{t('admin.reports.case')}</dt>
        <dd data-testid="report.case">
          {report.case_id && canOpenCase ? (
            <Link
              to="/safety/cases/$caseId"
              params={{ caseId: report.case_id }}
              className="underline"
              data-testid="report.case_link"
            >
              {t('admin.reports.open_case')}
            </Link>
          ) : report.case_id ? (
            t('admin.reports.has_case')
          ) : (
            t('admin.reports.no_case')
          )}
        </dd>
        {report.duplicate_of ? (
          <>
            <dt className="text-fg-2">{t('admin.reports.duplicate_of')}</dt>
            <dd>
              <Link
                to="/safety/reports/$reportId"
                params={{ reportId: report.duplicate_of }}
                className="underline"
                data-testid="report.primary_link"
              >
                {t('admin.reports.open_primary')}
              </Link>
            </dd>
          </>
        ) : null}
        <dt className="text-fg-2">{t('admin.reports.reporter_notified')}</dt>
        <dd>
          {report.reporter_notified_at
            ? formatDayTime(report.reporter_notified_at)
            : t('admin.reports.not_yet')}
        </dd>
        <dt className="text-fg-2">{t('admin.reports.column_created')}</dt>
        <dd>{formatDayTime(report.created_at)}</dd>
      </dl>
    </section>
  );
}

function ReasonField({
  value,
  onChange,
  shown,
  testId,
}: {
  value: string;
  onChange: (next: string) => void;
  shown: boolean;
  testId: string;
}) {
  return (
    <Field
      label={t('admin.reports.reason')}
      required
      hint={t('admin.reports.reason_hint')}
      error={shown && !reasonOk(value) ? t('admin.reports.reason_invalid') : undefined}
    >
      {(control) => (
        <TextArea
          {...control}
          rows={2}
          maxLength={2000}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId}
        />
      )}
    </Field>
  );
}

function Panel({
  title,
  testId,
  scope,
  children,
}: {
  title: string;
  testId: string;
  /** P-1079 (TRX-855): where a refused send looks for the field to focus. */
  scope?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <section
      ref={scope}
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      data-testid={testId}
    >
      <h2 className="text-heading-sm font-bold">{title}</h2>
      {children}
    </section>
  );
}

function TriageForm({ report, onReload }: { report: AdminReport; onReload: () => void }) {
  const actions = useReportActions(report);
  const [draft, setDraft] = useState<TriageDraft>({
    severity: report.severity,
    status: '',
    priority: '',
  });
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [stale, setStale] = useState(false);
  const body = triageBody(report, draft, reason);
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { scopeRef, focusInvalid } = useInvalidSubmit();
  const save = async () => {
    setShown(true);
    if (!body || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    const outcome = await actions.triage(body);
    if (outcome === 'stale') setStale(true);
  };
  return (
    <Panel title={t('admin.reports.triage')} testId="report.triage" scope={scopeRef}>
      {stale ? (
        <div data-testid="report.stale">
          <Notice live tone="warning" title={t('admin.reports.stale')}>
            <Button variant="secondary" size="compact" onClick={onReload}>
              {t('admin.reports.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      <Field label={t('admin.reports.column_severity')}>
        {(control) => (
          <Select
            {...control}
            value={String(draft.severity)}
            onChange={(event) => setDraft({ ...draft, severity: Number(event.target.value) })}
            data-testid="report.triage_severity"
          >
            {CASE_PRIORITIES.map((value) => (
              <option key={value} value={value}>
                {priorityOption(value)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label={t('admin.reports.triage_status')} requirement={t('admin.common.optional')}>
        {(control) => (
          <Select
            {...control}
            value={draft.status}
            onChange={(event) =>
              setDraft({ ...draft, status: event.target.value as TriageDraft['status'] })
            }
            data-testid="report.triage_status"
          >
            <option value="">{t('admin.reports.keep_status')}</option>
            <option value="triaged">{reportStatusLabel('triaged')}</option>
            <option value="in_review">{reportStatusLabel('in_review')}</option>
          </Select>
        )}
      </Field>
      <Field label={t('admin.reports.case_priority')} requirement={t('admin.common.optional')}>
        {(control) => (
          <Select
            {...control}
            value={draft.priority === '' ? '' : String(draft.priority)}
            onChange={(event) =>
              setDraft({
                ...draft,
                priority: event.target.value === '' ? '' : Number(event.target.value),
              })
            }
            data-testid="report.triage_priority"
          >
            <option value="">{t('admin.reports.keep_priority')}</option>
            {CASE_PRIORITIES.map((value) => (
              <option key={value} value={value}>
                {priorityOption(value)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <ReasonField
        value={reason}
        onChange={setReason}
        shown={shown}
        testId="report.triage_reason"
      />
      {shown && !body ? (
        <p className="text-body-sm text-fg-2" data-testid="report.triage_unchanged">
          {t('admin.reports.unchanged')}
        </p>
      ) : null}
      <Button
        loading={actions.busy}
        disabled={actions.busy}
        onClick={() => void save()}
        data-testid="report.triage_save"
      >
        {t('admin.reports.triage_save')}
      </Button>
    </Panel>
  );
}

function ResolveForm({ report }: { report: AdminReport }) {
  const actions = useReportActions(report);
  const reasons = useQuery(caseReasonsQuery());
  const [resolution, setResolution] = useState<'actioned' | 'dismissed' | ''>('');
  const [code, setCode] = useState('');
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { scopeRef, focusInvalid } = useInvalidSubmit();
  const send = async () => {
    setShown(true);
    if (resolution === '' || code === '' || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    await actions.resolve({ resolution, resolution_code: code, reason: reason.trim() });
  };
  return (
    <Panel title={t('admin.reports.resolve')} testId="report.resolve" scope={scopeRef}>
      <Field
        label={t('admin.reports.resolution')}
        required
        error={shown && resolution === '' ? t('admin.reports.choose_resolution') : undefined}
      >
        {(control) => (
          <Select
            {...control}
            value={resolution}
            onChange={(event) => setResolution(event.target.value as typeof resolution)}
            data-testid="report.resolution"
          >
            <option value="">{t('admin.case_decide.choose')}</option>
            <option value="actioned">{reportStatusLabel('actioned')}</option>
            <option value="dismissed">{reportStatusLabel('dismissed')}</option>
          </Select>
        )}
      </Field>
      <Field
        label={t('admin.reports.resolution_code')}
        required
        error={
          reasons.isError
            ? t('admin.case_decide.reasons_failed')
            : shown && code === ''
              ? t('admin.reports.choose_code')
              : undefined
        }
      >
        {(control) => (
          <Select
            {...control}
            value={code}
            disabled={!reasons.data}
            onChange={(event) => setCode(event.target.value)}
            data-testid="report.resolution_code"
          >
            <option value="">{t('admin.case_decide.choose')}</option>
            {(reasons.data?.items ?? []).map((item) => (
              <option key={item.code} value={item.code}>
                {item.code}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <ReasonField
        value={reason}
        onChange={setReason}
        shown={shown}
        testId="report.resolve_reason"
      />
      <p className="text-caption text-fg-2">{t('admin.reports.resolve_hint')}</p>
      <Button
        loading={actions.busy}
        disabled={actions.busy}
        onClick={() => void send()}
        data-testid="report.resolve_save"
      >
        {t('admin.reports.resolve')}
      </Button>
    </Panel>
  );
}

function DuplicateForm({ report }: { report: AdminReport }) {
  const actions = useReportActions(report);
  const [primary, setPrimary] = useState('');
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [refused, setRefused] = useState<'no_primary' | 'self' | undefined>();
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { scopeRef, focusInvalid } = useInvalidSubmit();
  const send = async () => {
    setShown(true);
    setRefused(undefined);
    if (primary.trim() === '' || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    const outcome = await actions.duplicate(primary, reason);
    if (outcome === 'no_primary' || outcome === 'self') setRefused(outcome);
  };
  return (
    <Panel title={t('admin.reports.duplicate')} testId="report.duplicate" scope={scopeRef}>
      <Field
        label={t('admin.reports.primary_ref')}
        required
        hint={t('admin.reports.primary_hint')}
        error={
          refused === 'self'
            ? t('admin.reports.primary_self')
            : refused === 'no_primary'
              ? t('admin.reports.no_primary')
              : shown && primary.trim() === ''
                ? t('admin.reports.primary_missing')
                : undefined
        }
      >
        {(control) => (
          <TextInput
            {...control}
            value={primary}
            placeholder="R-1042"
            onChange={(event) => {
              setPrimary(event.target.value);
              setRefused(undefined);
            }}
            data-testid="report.primary_ref"
          />
        )}
      </Field>
      <ReasonField
        value={reason}
        onChange={setReason}
        shown={shown}
        testId="report.duplicate_reason"
      />
      <Button
        variant="secondary"
        loading={actions.busy}
        disabled={actions.busy}
        onClick={() => void send()}
        data-testid="report.duplicate_save"
      >
        {t('admin.reports.duplicate_save')}
      </Button>
    </Panel>
  );
}
