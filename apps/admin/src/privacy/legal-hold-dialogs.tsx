import {
  Button,
  Dialog,
  Field,
  Select,
  TextArea,
  TextInput,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useState, type ReactNode } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { ErrorSummary, type SentRequest } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import {
  LEGAL_HOLD_SCOPES,
  REASON_MAX,
  REFERENCE_MAX,
  emptyPlaceDraft,
  placeBody,
  placeFieldOf,
  placeProblems,
  reasonOk,
  releaseBody,
  reviewDateBody,
  reviewDateOk,
  scopeLabel,
  tomorrowText,
  type LegalHold,
  type LegalHoldScope,
  type PlaceDraft,
  type PlaceField,
} from '../lib/legal-holds';
import { problemMessage, type ApiProblem } from '../lib/problem';
import { useHoldRequests, type HoldSendOutcome } from './legal-hold-queries';

// A36's three hold requests (MOD-16-ADM-02, P-1376): place a hold, release one, give one a new
// review date. Each is an approval request with a reason (5–2,000 characters) and, for an admin who
// may list admins, an optional named approver. Nothing changes until a second admin approves.

const FIELD_ID: Record<PlaceField, string> = {
  scope_id: 'hold-scope-id',
  reason: 'hold-reason',
  reference: 'hold-reference',
  review_at: 'hold-review-date',
};

const FIELD_ERROR: Record<PlaceField, () => string> = {
  scope_id: () => t('admin.legal_holds.scope_id_error'),
  reason: () => t('admin.legal_holds.reason_error'),
  reference: () => t('admin.legal_holds.reference_error'),
  review_at: () => t('admin.legal_holds.review_date_error'),
};

/** The API's field refusals by form field; anything else is the dialog's own line. */
const splitProblem = (problem: ApiProblem | undefined) => {
  const fields = new Map<PlaceField, string>();
  for (const error of problem?.errors ?? []) {
    const field = placeFieldOf(error.path);
    if (field) fields.set(field, FIELD_ERROR[field]());
  }
  const general = problem && fields.size === 0 ? problemMessage(problem) : undefined;
  return { fields, general };
};

/** "Any admin who may approve", or one named admin (never the sender). P-1445 reuses it. */
export function ApproverField({
  id,
  value,
  onChange,
  testId = 'hold.approver',
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  testId?: string;
}) {
  const { me } = useHolds();
  const { admins, allowed } = useAdminNames();
  if (!allowed) return null;
  const approvers = admins.filter(
    (admin) => admin.status === 'active' && admin.id !== me?.admin.id,
  );
  return (
    <Field
      id={id}
      label={t('admin.legal_holds.approver')}
      hint={t('admin.legal_holds.approver_hint')}
    >
      {(control) => (
        <Select
          {...control}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId}
        >
          <option value="">{t('admin.legal_holds.approver_any')}</option>
          {approvers.map((admin) => (
            <option key={admin.id} value={admin.id}>
              {admin.display_name}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

function ReasonInput({
  id,
  label,
  value,
  onChange,
  error,
  testId,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error: string | undefined;
  testId: string;
}) {
  return (
    <Field
      id={id}
      label={label}
      required
      hint={t('admin.legal_holds.reason_hint')}
      counter={{ value, max: REASON_MAX }}
      {...(error ? { error } : {})}
    >
      {(control) => (
        <TextArea
          {...control}
          rows={3}
          value={value}
          maxLength={REASON_MAX}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId}
        />
      )}
    </Field>
  );
}

function DateInput({
  id,
  value,
  onChange,
  error,
  testId,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  error: string | undefined;
  testId: string;
}) {
  const tomorrow = tomorrowText();
  return (
    <Field
      id={id}
      label={t('admin.legal_holds.review_date')}
      required
      hint={t('admin.legal_holds.review_date_hint')}
      className="w-64"
      {...(error ? { error } : {})}
    >
      {(control) => (
        <TextInput
          {...control}
          type="date"
          min={tomorrow}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId}
        />
      )}
    </Field>
  );
}

/** One request dialog's frame: title, the approval note, Cancel and Send. */
function RequestDialog({
  title,
  busy,
  onClose,
  onSend,
  testId,
  destructive = false,
  children,
}: {
  title: string;
  busy: boolean;
  onClose: () => void;
  onSend: () => void;
  testId: string;
  destructive?: boolean;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={title}
      description={t('admin.legal_holds.approval_note')}
      closeLabel={t('admin.common.close')}
      data-testid={testId}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button
            loading={busy}
            variant={destructive ? 'destructive' : 'primary'}
            onClick={onSend}
            data-testid="hold.send"
          >
            {t('admin.legal_holds.send')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">{children}</div>
    </Dialog>
  );
}

const handled = (
  outcome: HoldSendOutcome,
  onSent: (request: SentRequest) => void,
  setProblem: (problem: ApiProblem | undefined) => void,
) => {
  if (outcome.kind === 'sent') onSent(outcome.request);
  else if (outcome.kind === 'refused') setProblem(outcome.problem);
};

export function PlaceHoldDialog({
  onClose,
  onSent,
}: {
  onClose: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const requests = useHoldRequests();
  const [draft, setDraft] = useState<PlaceDraft>(emptyPlaceDraft);
  const [approverId, setApproverId] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const problems = placeProblems(draft);
  const server = splitProblem(problem);
  const errorOf = (field: PlaceField) =>
    shown && problems.includes(field) ? FIELD_ERROR[field]() : server.fields.get(field);
  const set = (next: Partial<PlaceDraft>) => {
    setProblem(undefined);
    setDraft((current) => ({ ...current, ...next }));
  };
  const send = () => {
    setShown(true);
    setProblem(undefined);
    if (problems.length > 0) {
      focusInvalid();
      return;
    }
    void requests
      .place(t('admin.legal_holds.place'), placeBody(draft, approverId || undefined))
      .then((outcome) => handled(outcome, onSent, setProblem));
  };
  const summary = (['scope_id', 'reason', 'reference', 'review_at'] as const)
    .map((field) => ({ field, message: errorOf(field) }))
    .filter((item): item is { field: PlaceField; message: string } => item.message !== undefined)
    .map((item) => ({ id: FIELD_ID[item.field], message: item.message }));

  return (
    <RequestDialog
      title={t('admin.legal_holds.place')}
      busy={requests.busy}
      onClose={onClose}
      onSend={send}
      testId="hold.place_dialog"
    >
      <ErrorSummary focused errors={summary} />
      <Field id="hold-scope-kind" label={t('admin.legal_holds.scope_kind')} required>
        {(control) => (
          <Select
            {...control}
            value={draft.scope_kind}
            onChange={(event) => set({ scope_kind: event.target.value as LegalHoldScope })}
            data-testid="hold.scope_kind"
          >
            {LEGAL_HOLD_SCOPES.map((scope) => (
              <option key={scope} value={scope}>
                {scopeLabel(scope)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field
        id={FIELD_ID.scope_id}
        label={t('admin.legal_holds.scope_id')}
        required
        hint={t('admin.legal_holds.scope_id_hint')}
        {...(errorOf('scope_id') ? { error: errorOf('scope_id') } : {})}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.scope_id}
            maxLength={36}
            autoComplete="off"
            className="font-mono"
            onChange={(event) => set({ scope_id: event.target.value })}
            data-testid="hold.scope_id"
          />
        )}
      </Field>
      <ReasonInput
        id={FIELD_ID.reason}
        label={t('admin.legal_holds.reason')}
        value={draft.reason}
        onChange={(reason) => set({ reason })}
        error={errorOf('reason')}
        testId="hold.reason"
      />
      <Field
        id={FIELD_ID.reference}
        label={t('admin.legal_holds.reference')}
        requirement={t('admin.common.optional')}
        hint={t('admin.legal_holds.reference_hint')}
        {...(errorOf('reference') ? { error: errorOf('reference') } : {})}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.reference}
            maxLength={REFERENCE_MAX}
            onChange={(event) => set({ reference: event.target.value })}
            data-testid="hold.reference"
          />
        )}
      </Field>
      <DateInput
        id={FIELD_ID.review_at}
        value={draft.review_date}
        onChange={(review_date) => set({ review_date })}
        error={errorOf('review_at')}
        testId="hold.review_date"
      />
      <ApproverField id="hold-approver" value={approverId} onChange={setApproverId} />
      {server.general ? (
        <p role="alert" className="text-body-sm text-error" data-testid="hold.refused">
          {server.general}
        </p>
      ) : null}
    </RequestDialog>
  );
}

export function ReleaseHoldDialog({
  hold,
  onClose,
  onSent,
}: {
  hold: Pick<LegalHold, 'id' | 'public_ref'>;
  onClose: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const requests = useHoldRequests();
  const [note, setNote] = useState('');
  const [approverId, setApproverId] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const server = splitProblem(problem);
  const noteError =
    shown && !reasonOk(note) ? t('admin.legal_holds.reason_error') : server.fields.get('reason');
  const send = () => {
    setShown(true);
    setProblem(undefined);
    if (!reasonOk(note)) {
      focusInvalid();
      return;
    }
    void requests
      .release(t('admin.legal_holds.release'), hold.id, releaseBody(note, approverId || undefined))
      .then((outcome) => handled(outcome, onSent, setProblem));
  };
  return (
    <RequestDialog
      title={t('admin.legal_holds.release_title', { ref: hold.public_ref })}
      busy={requests.busy}
      onClose={onClose}
      onSend={send}
      destructive
      testId="hold.release_dialog"
    >
      <p className="text-body-sm">{t('admin.legal_holds.release_explain')}</p>
      <ReasonInput
        id="hold-release-note"
        label={t('admin.legal_holds.release_note')}
        value={note}
        onChange={(value) => {
          setProblem(undefined);
          setNote(value);
        }}
        error={noteError}
        testId="hold.release_note"
      />
      <ApproverField id="hold-release-approver" value={approverId} onChange={setApproverId} />
      {server.general ? (
        <p role="alert" className="text-body-sm text-error" data-testid="hold.refused">
          {server.general}
        </p>
      ) : null}
    </RequestDialog>
  );
}

export function ReviewDateDialog({
  hold,
  onClose,
  onSent,
}: {
  hold: Pick<LegalHold, 'id' | 'public_ref'>;
  onClose: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const requests = useHoldRequests();
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [approverId, setApproverId] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const server = splitProblem(problem);
  const dateError =
    shown && !reviewDateOk(date)
      ? t('admin.legal_holds.review_date_error')
      : server.fields.get('review_at');
  const reasonError =
    shown && !reasonOk(reason) ? t('admin.legal_holds.reason_error') : server.fields.get('reason');
  const send = () => {
    setShown(true);
    setProblem(undefined);
    if (!reviewDateOk(date) || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    void requests
      .reviewDate(
        t('admin.legal_holds.review_date_change'),
        hold.id,
        reviewDateBody(date, reason, approverId || undefined),
      )
      .then((outcome) => handled(outcome, onSent, setProblem));
  };
  return (
    <RequestDialog
      title={t('admin.legal_holds.review_date_title', { ref: hold.public_ref })}
      busy={requests.busy}
      onClose={onClose}
      onSend={send}
      testId="hold.review_dialog"
    >
      <DateInput
        id="hold-new-review-date"
        value={date}
        onChange={(value) => {
          setProblem(undefined);
          setDate(value);
        }}
        error={dateError}
        testId="hold.new_review_date"
      />
      <ReasonInput
        id="hold-review-reason"
        label={t('admin.legal_holds.reason')}
        value={reason}
        onChange={(value) => {
          setProblem(undefined);
          setReason(value);
        }}
        error={reasonError}
        testId="hold.review_reason"
      />
      <ApproverField id="hold-review-approver" value={approverId} onChange={setApproverId} />
      {server.general ? (
        <p role="alert" className="text-body-sm text-error" data-testid="hold.refused">
          {server.general}
        </p>
      ) : null}
    </RequestDialog>
  );
}
