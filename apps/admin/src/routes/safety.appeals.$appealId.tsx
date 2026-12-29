import {
  Button,
  Field,
  Notice,
  StatusBadge,
  TextArea,
  useGroupError,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, SentNotices, type SentRequest } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  APPEAL_MESSAGE_KEYS,
  NOTE_MAX,
  appealAccess,
  isOpen,
  noteOk,
  reasonOk,
  type AppealDecision,
  type AppealDetail,
} from '../lib/appeals';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { memberLabel } from '../lib/reports';
import { SlaCell } from '../review-queue/sla-cell';
import { useAppealActions, type AppealOutcome } from '../safety/appeal-actions';
import { actionLabel, appealStatusLabel, sanctionKindLabel } from '../safety/appeal-labels';
import { appealQuery1 } from '../safety/appeal-queries';
import { EvidenceLauncher } from '../safety/evidence-viewer';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A16 `/safety/appeals/:id` (MOD-09-ADM-03, P-0793; MOD-09 plan rules 23–25;
// coordinator, 22 Dec 2026): one appeal, showing its reference. The original decision, the
// appeal's text, the member's history and the case; claim, then uphold or overturn with a note
// and the admin's reason (appeals.decide). Rule 24: the original decider does neither. Rule 25:
// overturning lifts the sanction and credits the overlapping paid days, and overturning a ban goes
// for the unban approval (202). The member's message is fixed by the decision (GAP-MOD09-92). The
// screenshots open through the shared evidence viewer (conversations.read_reported).

export const Route = createFileRoute('/safety/appeals/$appealId')({ component: AppealPage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function AppealPage() {
  const { appealId } = Route.useParams();
  const valid = UUID.test(appealId);
  const { holds } = useHolds();
  const query = useQuery({ ...appealQuery1(appealId), enabled: valid });
  const [sent, setSent] = useState<SentRequest[]>([]);
  const crumbs = (label: string) => [
    ...breadcrumbsFor('/safety/appeals').map((crumb) =>
      crumb.to ? crumb : { ...crumb, to: '/safety/appeals' },
    ),
    { label },
  ];
  const title = t('admin.appeals.appeal');
  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs(title)} />
        <div data-testid="appeal.not_found">
          <Notice tone="error" title={t('admin.appeals.not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs(title)} />
        <LoadFailed
          title={t('admin.appeals.appeal_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs(title)} />
        <Loading />
      </>
    );
  }
  const appeal = query.data as AppealDetail;
  const access = appealAccess(appeal);
  return (
    <>
      <PageHeader
        title={appeal.public_ref}
        description={appealStatusLabel(appeal.status)}
        crumbs={crumbs(appeal.public_ref)}
      />
      <SentNotices sent={sent} />
      <AppealDetails appeal={appeal} canOpenCase={holds('cases.read')} />
      <div className="mt-4">
        {access === 'claim' ? (
          <ClaimPanel key={appeal.status} appeal={appeal} />
        ) : access === 'decide' ? (
          <DecidePanel
            key={appeal.status}
            appeal={appeal}
            onSent={(request) => setSent((list) => [request, ...list])}
          />
        ) : access === 'original_decider' ? (
          <p className="text-body-sm text-fg-2" data-testid="appeal.why_not">
            {t('admin.appeals.why_original_decider')}
          </p>
        ) : (
          <Decided appeal={appeal} />
        )}
      </div>
      {holds('conversations.read_reported') ? (
        <EvidenceLauncher key={appeal.id} source={{ kind: 'appeal', appeal }} />
      ) : (
        <p className="mt-4 text-body-sm text-fg-2" data-testid="evidence.no_permission">
          {t('admin.evidence.no_permission')}
        </p>
      )}
    </>
  );
}

function AppealDetails({ appeal, canOpenCase }: { appeal: AppealDetail; canOpenCase: boolean }) {
  const row = (label: string, value: ReactNode, testId: string) => (
    <>
      <dt className="font-bold">{label}</dt>
      <dd data-testid={testId}>{value}</dd>
    </>
  );
  const sanction =
    appeal.target.type === 'warning'
      ? sanctionKindLabel('warning')
      : t('admin.appeals.restriction_dates', {
          kind: sanctionKindLabel(appeal.target.kind),
          from: formatDayTime(appeal.target.starts_at),
          until: appeal.target.ends_at
            ? formatDayTime(appeal.target.ends_at)
            : t('admin.appeals.no_end'),
        });
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <section className="flex flex-col gap-3" data-testid="appeal.details">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body-sm">
          {row(
            t('admin.appeals.column_member'),
            memberLabel(appeal.member, t('admin.cases.erased'), t('admin.reports.no_member')),
            'appeal.member',
          )}
          {row(
            t('admin.appeals.column_status'),
            <StatusBadge tone={isOpen(appeal) ? 'warning' : 'neutral'}>
              {appealStatusLabel(appeal.status)}
            </StatusBadge>,
            'appeal.status',
          )}
          {row(t('admin.appeals.column_sanction'), sanction, 'appeal.sanction')}
          {row(
            t('admin.appeals.original'),
            t('admin.appeals.original_line', {
              action: actionLabel(appeal.original.action),
              reason: appeal.original.reason_code,
              who: appeal.original.decided_by?.display_name ?? t('admin.appeals.automatic'),
              when: formatDayTime(appeal.original.decided_at),
            }),
            'appeal.original',
          )}
          {appeal.original_note
            ? row(t('admin.appeals.original_note'), appeal.original_note, 'appeal.original_note')
            : null}
          {isOpen(appeal) && appeal.sla_due_at
            ? row(
                t('admin.appeals.column_sla'),
                <SlaCell dueAt={appeal.sla_due_at} overdue={appeal.overdue} />,
                'appeal.sla',
              )
            : null}
          {row(
            t('admin.appeals.column_created'),
            formatDayTime(appeal.created_at),
            'appeal.created',
          )}
          {appeal.case_id
            ? row(
                t('admin.appeals.case'),
                canOpenCase ? (
                  <Link
                    to="/safety/cases/$caseId"
                    params={{ caseId: appeal.case_id }}
                    className="underline"
                    data-testid="appeal.case_link"
                  >
                    {t('admin.appeals.open_case')}
                  </Link>
                ) : (
                  t('admin.appeals.case_no_access')
                ),
                'appeal.case',
              )
            : null}
        </dl>
        <div>
          <h2 className="mb-1 text-heading-sm font-bold">{t('admin.appeals.text')}</h2>
          <p className="whitespace-pre-wrap text-body-sm" data-testid="appeal.text">
            {appeal.text}
          </p>
        </div>
      </section>
      <section data-testid="appeal.history">
        <h2 className="mb-2 text-heading-sm font-bold">{t('admin.appeals.history')}</h2>
        {appeal.history.length === 0 ? (
          <p className="text-body-sm text-fg-2">{t('admin.appeals.history_empty')}</p>
        ) : (
          <ol className="flex flex-col gap-1 text-body-sm">
            {appeal.history.map((entry) => (
              <li key={entry.id} data-testid="appeal.history_item">
                <span className="font-bold">{actionLabel(entry.action)}</span>{' '}
                <span className="font-mono text-caption">{entry.reason_code}</span> ·{' '}
                {entry.admin?.display_name ?? t('admin.appeals.automatic')} ·{' '}
                {formatDayTime(entry.created_at)}
                {entry.expires_at
                  ? ` · ${t('admin.appeals.until', { when: formatDayTime(entry.expires_at) })}`
                  : null}
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

const refusedText = (outcome: AppealOutcome) =>
  outcome.kind !== 'refused'
    ? undefined
    : outcome.why === 'original_decider'
      ? t('admin.appeals.why_original_decider')
      : outcome.why === 'already_claimed'
        ? t('admin.appeals.refused_claimed')
        : t('admin.appeals.refused_state');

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
      label={t('admin.appeals.reason')}
      required
      hint={t('admin.appeals.reason_hint')}
      error={shown && !reasonOk(value) ? t('admin.appeals.reason_invalid') : undefined}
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

function ClaimPanel({ appeal }: { appeal: AppealDetail }) {
  const actions = useAppealActions(appeal);
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [refused, setRefused] = useState<string | undefined>();
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const claim = async () => {
    setShown(true);
    setRefused(undefined);
    if (!reasonOk(reason)) {
      focusInvalid();
      return;
    }
    setRefused(refusedText(await actions.claim(reason)));
  };
  return (
    <section
      className="flex max-w-xl flex-col gap-3 rounded-md border border-border p-4"
      data-testid="appeal.claim"
    >
      <h2 className="text-heading-sm font-bold">{t('admin.appeals.claim')}</h2>
      <p className="text-body-sm text-fg-2">{t('admin.appeals.claim_body')}</p>
      <ReasonField value={reason} onChange={setReason} shown={shown} testId="appeal.claim_reason" />
      {refused ? (
        <p role="alert" className="text-body-sm text-error" data-testid="appeal.refused">
          {refused}
        </p>
      ) : null}
      <div>
        <Button
          onClick={() => void claim()}
          disabled={actions.busy}
          data-testid="appeal.claim_save"
        >
          {t('admin.appeals.claim')}
        </Button>
      </div>
    </section>
  );
}

function DecidePanel({
  appeal,
  onSent,
}: {
  appeal: AppealDetail;
  onSent: (request: SentRequest) => void;
}) {
  const actions = useAppealActions(appeal);
  const [decision, setDecision] = useState<AppealDecision | ''>('');
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [refused, setRefused] = useState<string | undefined>();
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const decide = async () => {
    setShown(true);
    setRefused(undefined);
    if (decision === '' || !noteOk(note) || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    const outcome = await actions.decide(decision, note, reason);
    if (outcome.kind === 'sent') onSent(outcome.request);
    setRefused(refusedText(outcome));
  };
  const isBan = appeal.target.type === 'restriction' && appeal.target.kind === 'banned';
  // P-1079 (TRX-855): the decision's error is tied to its group, and read when focus reaches it.
  const decisionError = useGroupError(shown && decision === '' ? 'missing' : undefined);
  return (
    <section
      className="flex max-w-xl flex-col gap-3 rounded-md border border-border p-4"
      data-testid="appeal.decide"
    >
      <h2 className="text-heading-sm font-bold">{t('admin.appeals.decide')}</h2>
      <fieldset className="flex flex-col gap-2" {...decisionError.group}>
        <legend className="text-body-sm font-bold">{t('admin.appeals.decision')}</legend>
        {(['uphold', 'overturn'] as const).map((value) => (
          <label key={value} className="inline-flex items-center gap-2 text-body-sm">
            <input
              type="radio"
              name="appeal-decision"
              value={value}
              checked={decision === value}
              onChange={() => setDecision(value)}
              data-testid={`appeal.decision_${value}`}
            />
            {t(value === 'uphold' ? 'admin.appeals.uphold' : 'admin.appeals.overturn')}
          </label>
        ))}
        {shown && decision === '' ? (
          <p id={decisionError.errorId} className="text-body-sm text-error">
            {t('admin.appeals.decision_missing')}
          </p>
        ) : null}
      </fieldset>
      {decision === 'overturn' ? (
        <div data-testid="appeal.overturn_effect">
          <Notice
            live
            tone="warning"
            title={t(isBan ? 'admin.appeals.overturn_ban' : 'admin.appeals.overturn_effect')}
          />
        </div>
      ) : null}
      {decision !== '' ? (
        <p className="text-body-sm text-fg-2" data-testid="appeal.member_message">
          {t('admin.appeals.member_message', { key: APPEAL_MESSAGE_KEYS[decision] })}
        </p>
      ) : null}
      <Field
        label={t('admin.appeals.note')}
        required
        hint={t('admin.appeals.note_hint')}
        error={shown && !noteOk(note) ? t('admin.appeals.note_invalid') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={3}
            maxLength={NOTE_MAX}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            data-testid="appeal.note"
          />
        )}
      </Field>
      <ReasonField
        value={reason}
        onChange={setReason}
        shown={shown}
        testId="appeal.decide_reason"
      />
      {refused ? (
        <p role="alert" className="text-body-sm text-error" data-testid="appeal.refused">
          {refused}
        </p>
      ) : null}
      <div>
        <Button
          onClick={() => void decide()}
          disabled={actions.busy}
          data-testid="appeal.decide_save"
        >
          {t('admin.appeals.decide')}
        </Button>
      </div>
    </section>
  );
}

function Decided({ appeal }: { appeal: AppealDetail }) {
  return (
    <section className="rounded-md border border-border p-4" data-testid="appeal.decided">
      <h2 className="mb-2 text-heading-sm font-bold">{appealStatusLabel(appeal.status)}</h2>
      {appeal.decided_at ? (
        <p className="text-body-sm" data-testid="appeal.decided_line">
          {t('admin.appeals.decided_line', {
            who: appeal.decided_by?.display_name ?? t('admin.appeals.automatic'),
            when: formatDayTime(appeal.decided_at),
          })}
        </p>
      ) : null}
      {appeal.decision_note ? (
        <p className="mt-1 whitespace-pre-wrap text-body-sm" data-testid="appeal.decision_note">
          {appeal.decision_note}
        </p>
      ) : null}
    </section>
  );
}
