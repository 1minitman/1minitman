import { Button, Dialog, Field, TextArea, TextInput, useInvalidSubmit } from '@1minitman/ui-web';
import { useState, type ReactNode } from 'react';
import {
  UPLOAD_FAILED,
  evidenceFileProblem,
  evidenceTypeOf,
  type EvidenceMimeType,
} from '../lib/evidence-upload';
import { t } from '../lib/i18n';
import { REASON_MAX, reasonOk } from '../lib/legal-holds';
import { birthDateOk, workBody, type PrivacyRequest } from '../lib/privacy-requests';
import { problemMessage, type ApiProblem } from '../lib/problem';
import { ApproverField } from './legal-hold-dialogs';
import type { Evidence, WriteOutcome } from './request-queries';

// The request page's dialogs (P-1452, TRX-1227). Every write takes a reason (5–2,000 characters),
// shown in the audit log; a refusal is shown in the dialog, which stays open. An `illegal_state`
// refusal (the request changed, or rule 22's identity is missing) has its own words.

const NOTES_MAX = 2000;

/** The API's refusal in words. */
export const refusalText = (problem: ApiProblem) =>
  problem.reason === 'illegal_state'
    ? t('admin.privacy.request_refused_state')
    : problemMessage(problem);

function ReasonField({
  id,
  label,
  hint,
  value,
  onChange,
  error,
  testId,
}: {
  id: string;
  label: string;
  hint: string;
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
      hint={hint}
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

function Frame({
  title,
  busy,
  onClose,
  onSend,
  send,
  destructive = false,
  testId,
  children,
}: {
  title: string;
  busy: boolean;
  onClose: () => void;
  onSend: () => void;
  send: string;
  destructive?: boolean;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={title}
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
            data-testid="request.send"
          >
            {send}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">{children}</div>
    </Dialog>
  );
}

/**
 * One reason, then one call: Complete (the note), Reject, Withdraw, the address reveal and an
 * evidence file's link. `onSend` returns the outcome; a success closes the dialog.
 */
export function ReasonDialog<T>({
  title,
  explain,
  label,
  send,
  destructive,
  busy,
  onClose,
  onSend,
  onDone,
  testId,
}: {
  title: string;
  explain?: string;
  label: string;
  send: string;
  destructive?: boolean;
  busy: boolean;
  onClose: () => void;
  onSend: (reason: string) => Promise<WriteOutcome<T>>;
  onDone: (value: T) => void;
  testId: string;
}) {
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const error = shown && !reasonOk(reason) ? t('admin.privacy.reason_error') : undefined;
  const submit = () => {
    setShown(true);
    setProblem(undefined);
    if (!reasonOk(reason)) {
      focusInvalid();
      return;
    }
    void onSend(reason.trim()).then((outcome) => {
      if (outcome.kind === 'done') onDone(outcome.value);
      else if (outcome.kind === 'refused') setProblem(outcome.problem);
    });
  };
  return (
    <Frame
      title={title}
      busy={busy}
      onClose={onClose}
      onSend={submit}
      send={send}
      testId={testId}
      {...(destructive ? { destructive } : {})}
    >
      {explain ? <p className="text-body-sm">{explain}</p> : null}
      <ReasonField
        id={`${testId}-reason`}
        label={label}
        hint={t('admin.privacy.reason_hint')}
        value={reason}
        onChange={(value) => {
          setProblem(undefined);
          setReason(value);
        }}
        error={error}
        testId="request.reason"
      />
      {problem ? (
        <p role="alert" className="text-body-sm text-error" data-testid="request.refused">
          {refusalText(problem)}
        </p>
      ) : null}
    </Frame>
  );
}

/** "Work on it": move an open request on, replace the notes, record the identity (rule 22). */
export function WorkDialog({
  request,
  offerIdentity,
  busy,
  onClose,
  onSend,
  onDone,
}: {
  request: PrivacyRequest;
  offerIdentity: boolean;
  busy: boolean;
  onClose: () => void;
  onSend: (body: Record<string, unknown>) => Promise<WriteOutcome<PrivacyRequest>>;
  onDone: () => void;
}) {
  const [notes, setNotes] = useState(request.notes ?? '');
  const [identity, setIdentity] = useState(false);
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const error = shown && !reasonOk(reason) ? t('admin.privacy.reason_error') : undefined;
  const submit = () => {
    setShown(true);
    setProblem(undefined);
    if (!reasonOk(reason)) {
      focusInvalid();
      return;
    }
    void onSend(workBody(request, { notes, identity, reason })).then((outcome) => {
      if (outcome.kind === 'done') onDone();
      else if (outcome.kind === 'refused') setProblem(outcome.problem);
    });
  };
  return (
    <Frame
      title={t('admin.privacy.request_work_title', { ref: request.public_ref })}
      busy={busy}
      onClose={onClose}
      onSend={submit}
      send={t('admin.privacy.request_work_save')}
      testId="request.work_dialog"
    >
      {request.status === 'open' ? (
        <p className="text-body-sm">{t('admin.privacy.request_work_explain')}</p>
      ) : null}
      <Field
        id="request-notes"
        label={t('admin.privacy.request_notes')}
        counter={{ value: notes, max: NOTES_MAX }}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={4}
            value={notes}
            maxLength={NOTES_MAX}
            onChange={(event) => setNotes(event.target.value)}
            data-testid="request.notes"
          />
        )}
      </Field>
      {offerIdentity ? (
        <label className="inline-flex min-h-11 items-center gap-2 text-body-sm font-bold">
          <input
            type="checkbox"
            className="size-5"
            checked={identity}
            onChange={(event) => setIdentity(event.target.checked)}
            data-testid="request.identity"
          />
          {t('admin.privacy.request_identity_confirm')}
        </label>
      ) : null}
      <ReasonField
        id="request-work-reason"
        label={t('admin.privacy.reason')}
        hint={t('admin.privacy.reason_hint')}
        value={reason}
        onChange={(value) => {
          setProblem(undefined);
          setReason(value);
        }}
        error={error}
        testId="request.reason"
      />
      {problem ? (
        <p role="alert" className="text-body-sm text-error" data-testid="request.refused">
          {refusalText(problem)}
        </p>
      ) : null}
    </Frame>
  );
}

/**
 * "Rectify birth date" (P-1458, TRX-1233; rule 28): the corrected date, a reason and an optional
 * approver. An approval request under `privacy.rectify`: nothing changes until a second holder
 * approves, and approving completes the request. 409 `minor_at_sign_up` has its own words.
 */
export function RectifyDialog({
  request,
  busy,
  onClose,
  onSend,
  onDone,
}: {
  request: PrivacyRequest;
  busy: boolean;
  onClose: () => void;
  onSend: (
    body: Record<string, unknown>,
  ) => Promise<WriteOutcome<{ approval_id: string; expires_at: string }>>;
  onDone: (request: { approval_id: string; expires_at: string }) => void;
}) {
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [approverId, setApproverId] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const dateError = shown && !birthDateOk(date) ? t('admin.privacy.rectify_date_error') : undefined;
  const reasonError = shown && !reasonOk(reason) ? t('admin.privacy.reason_error') : undefined;
  const submit = () => {
    setShown(true);
    setProblem(undefined);
    if (!birthDateOk(date) || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    void onSend({
      birth_date: date,
      reason: reason.trim(),
      ...(approverId ? { approver_id: approverId } : {}),
    }).then((outcome) => {
      if (outcome.kind === 'done') onDone(outcome.value);
      else if (outcome.kind === 'refused') setProblem(outcome.problem);
    });
  };
  return (
    <Frame
      title={t('admin.privacy.rectify_title', { ref: request.public_ref })}
      busy={busy}
      onClose={onClose}
      onSend={submit}
      send={t('admin.privacy.rectify_send')}
      testId="request.rectify_dialog"
    >
      <p className="text-body-sm">{t('admin.privacy.rectify_explain')}</p>
      <Field
        id="rectify-date"
        label={t('admin.privacy.rectify_date')}
        required
        className="w-64"
        {...(dateError ? { error: dateError } : {})}
      >
        {(control) => (
          <TextInput
            {...control}
            type="date"
            max={new Date().toISOString().slice(0, 10)}
            value={date}
            onChange={(event) => {
              setProblem(undefined);
              setDate(event.target.value);
            }}
            data-testid="request.rectify_date"
          />
        )}
      </Field>
      <ReasonField
        id="request-rectify-reason"
        label={t('admin.privacy.reason')}
        hint={t('admin.privacy.reason_hint')}
        value={reason}
        onChange={(value) => {
          setProblem(undefined);
          setReason(value);
        }}
        error={reasonError}
        testId="request.reason"
      />
      <ApproverField
        id="rectify-approver"
        value={approverId}
        onChange={setApproverId}
        testId="request.rectify_approver"
      />
      {problem ? (
        <p role="alert" className="text-body-sm text-error" data-testid="request.refused">
          {problem.reason === 'minor_at_sign_up'
            ? t('admin.privacy.rectify_minor')
            : refusalText(problem)}
        </p>
      ) : null}
    </Frame>
  );
}

const FILE_PROBLEM_TEXT = {
  type: 'admin.privacy.evidence_upload_file_error',
  empty: 'admin.privacy.evidence_upload_file_error',
  too_large: 'admin.privacy.evidence_upload_too_large',
} as const;

/** The upload's refusals in words: its own reasons first. */
const uploadRefusalText = (problem: ApiProblem) =>
  problem.reason === UPLOAD_FAILED
    ? t('admin.privacy.evidence_upload_failed')
    : problem.reason === 'upload_mismatch'
      ? t('admin.privacy.evidence_upload_mismatch')
      : problem.reason === 'payload_too_large'
        ? t('admin.privacy.evidence_upload_too_large')
        : refusalText(problem);

/**
 * P-1479 (TRX-1254): one evidence file (a photo or a PDF) and the reason, audited with the type
 * and size only. The file is checked before anything is sent; the API checks it again.
 */
export function UploadDialog({
  busy,
  onClose,
  onSend,
  onDone,
}: {
  busy: boolean;
  onClose: () => void;
  onSend: (
    file: File,
    mimeType: EvidenceMimeType,
    reason: string,
  ) => Promise<WriteOutcome<Evidence>>;
  onDone: (file: Evidence) => void;
}) {
  const [file, setFile] = useState<File>();
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<ApiProblem>();
  const { focusInvalid } = useInvalidSubmit();
  const fileProblem = file ? evidenceFileProblem(file) : ('type' as const);
  const fileError = shown && fileProblem ? t(FILE_PROBLEM_TEXT[fileProblem]) : undefined;
  const reasonError = shown && !reasonOk(reason) ? t('admin.privacy.reason_error') : undefined;
  const submit = () => {
    setShown(true);
    setProblem(undefined);
    const mimeType = file ? evidenceTypeOf(file) : undefined;
    if (!file || fileProblem || !mimeType || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    void onSend(file, mimeType, reason.trim()).then((outcome) => {
      if (outcome.kind === 'done') onDone(outcome.value);
      else if (outcome.kind === 'refused') setProblem(outcome.problem);
    });
  };
  return (
    <Frame
      title={t('admin.privacy.evidence_upload_title')}
      busy={busy}
      onClose={onClose}
      onSend={submit}
      send={t('admin.privacy.evidence_upload_send')}
      testId="request.upload_dialog"
    >
      <p className="text-body-sm">{t('admin.privacy.evidence_upload_explain')}</p>
      <Field
        id="evidence-upload-file"
        label={t('admin.privacy.evidence_upload_file')}
        required
        {...(fileError ? { error: fileError } : {})}
      >
        {(control) => (
          <input
            {...control}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,.heic,application/pdf"
            className="text-body-sm"
            disabled={busy}
            onChange={(event) => {
              setProblem(undefined);
              setFile(event.target.files?.[0]);
            }}
            data-testid="request.upload_file"
          />
        )}
      </Field>
      <ReasonField
        id="request-upload-reason"
        label={t('admin.privacy.reason')}
        hint={t('admin.privacy.reason_hint')}
        value={reason}
        onChange={(value) => {
          setProblem(undefined);
          setReason(value);
        }}
        error={reasonError}
        testId="request.reason"
      />
      {problem ? (
        <p role="alert" className="text-body-sm text-error" data-testid="request.refused">
          {uploadRefusalText(problem)}
        </p>
      ) : null}
    </Frame>
  );
}
