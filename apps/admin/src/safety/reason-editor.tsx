import {
  Button,
  Field,
  Notice,
  Select,
  TextArea,
  TextInput,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useState, type ReactNode } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { t, type MessageKey } from '../lib/i18n';
import { problemMessage, type ApiProblem } from '../lib/problem';
import {
  CODE_PATTERN,
  SANCTION_CATEGORIES,
  SORT_MAX,
  draftFromReason,
  emptyReasonDraft,
  isBundledKey,
  keyText,
  reasonDraftProblems,
  reasonOk,
  retiresLastInCategory,
  type ReasonDraft,
  type ReasonField,
  type SanctionCategory,
  type SanctionReason,
} from '../lib/sanctions';
import { useSanctionActions } from './sanction-actions';
import { categoryLabel, reasonProblemText, serverFieldText } from './sanction-labels';

const FIELD_LABELS: Record<ReasonField, MessageKey> = {
  code: 'admin.sanctions.code',
  label_key: 'admin.sanctions.label_key',
  member_message_key: 'admin.sanctions.member_message_key',
  member_warning_key: 'admin.sanctions.member_warning_key',
  sort: 'admin.sanctions.sort',
};

// A16's reason code form (MOD-09-ADM-03 part b, P-0794; coordinator, 22 Dec 2026). One form adds a
// code or changes one (the code never changes; retire it by making it inactive). Both are approval
// requests. The two keys name copy, not words: a key the bundled catalogue lacks is a warning, not
// a block, since the API also takes a published translation string (Q2); for the member's message
// the warning is prominent, because a member would otherwise see the raw key (the seeded keys
// without words are GAP-MOD09-94). Retiring the last active reason of a category asks first, naming it
// (Q3).

export function ReasonForm({
  stored,
  reasons,
  onSent,
  onReload,
  onCancel,
}: {
  /** The stored row for a change; none for a new code. */
  stored?: SanctionReason;
  /** The whole list as read (Q3's check). */
  reasons: readonly SanctionReason[];
  onSent: (request: SentRequest) => void;
  onReload: () => void;
  onCancel: () => void;
}) {
  const actions = useSanctionActions();
  const isNew = stored === undefined;
  const [draft, setDraft] = useState<ReasonDraft>(() =>
    stored ? draftFromReason(stored) : emptyReasonDraft(),
  );
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [stale, setStale] = useState(false);
  const [duplicate, setDuplicate] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [server, setServer] = useState<ApiProblem | undefined>();
  const problems = reasonDraftProblems(draft, stored);
  const lastInCategory = stored ? retiresLastInCategory(draft, stored, reasons) : false;

  const problemOf = (field: ReasonField) => {
    if (field === 'code' && duplicate) return t('admin.sanctions.code_taken');
    const local = problems.find((problem) => problem.field === field);
    if (shown && local) return reasonProblemText(local);
    const remote = server?.errors.find((error) => error.path === field);
    return remote ? serverFieldText(remote.code, t(FIELD_LABELS[field])) : undefined;
  };
  const set = (next: Partial<ReasonDraft>) => {
    setServer(undefined);
    setConfirming(false);
    if (next.code !== undefined) setDuplicate(false);
    setDraft((current) => ({ ...current, ...next }));
  };

  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const send = async (confirmed: boolean) => {
    setShown(true);
    setServer(undefined);
    if (problems.length > 0 || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    if (lastInCategory && !confirmed) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    const outcome = isNew
      ? await actions.createReason(draft, reason)
      : await actions.changeReason(stored, draft, reason);
    if (outcome.kind === 'sent') onSent(outcome.request);
    else if (outcome.kind === 'stale') setStale(true);
    else if (outcome.kind === 'duplicate') setDuplicate(true);
    else if (outcome.kind === 'invalid' || outcome.kind === 'refused') setServer(outcome.problem);
  };

  const label = draft.label_key.trim();
  const message = draft.member_message_key.trim();
  const warning = draft.member_warning_key.trim();
  const noChange = shown && problems.some((problem) => problem.field === 'form');

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void send(false);
      }}
      data-testid="reason.form"
    >
      {stale ? (
        <div data-testid="reason.stale">
          <Notice live tone="warning" title={t('admin.sanctions.reason_stale')}>
            <Button variant="secondary" size="compact" type="button" onClick={onReload}>
              {t('admin.sanctions.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      {isNew ? (
        <Field
          label={t('admin.sanctions.code')}
          required
          hint={t('admin.sanctions.code_hint')}
          error={problemOf('code')}
        >
          {(control) => (
            <TextInput
              {...control}
              value={draft.code}
              maxLength={40}
              pattern={CODE_PATTERN.source}
              className="font-mono"
              onChange={(event) => set({ code: event.target.value })}
              data-testid="reason.code"
            />
          )}
        </Field>
      ) : (
        <p className="text-body-sm">
          <span className="font-bold">{t('admin.sanctions.code')}: </span>
          <span className="font-mono" data-testid="reason.code_fixed">
            {stored.code}
          </span>
        </p>
      )}
      <Field label={t('admin.sanctions.category')} required>
        {(control) => (
          <Select
            {...control}
            value={draft.category}
            onChange={(event) => set({ category: event.target.value as SanctionCategory })}
            data-testid="reason.category"
          >
            {SANCTION_CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {categoryLabel(category)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field
        label={t('admin.sanctions.label_key')}
        required
        hint={t('admin.sanctions.label_key_hint')}
        error={problemOf('label_key')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.label_key}
            maxLength={100}
            className="font-mono"
            onChange={(event) => set({ label_key: event.target.value })}
            data-testid="reason.label_key"
          />
        )}
      </Field>
      <KeyPreview value={label} testId="reason.label_preview">
        <p className="text-body-sm text-warning" data-testid="reason.label_unknown">
          {t('admin.sanctions.label_unknown')}
        </p>
      </KeyPreview>
      <Field
        label={t('admin.sanctions.member_message_key')}
        requirement={t('admin.common.optional')}
        hint={t('admin.sanctions.member_message_hint')}
        error={problemOf('member_message_key')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.member_message_key}
            maxLength={100}
            className="font-mono"
            onChange={(event) => set({ member_message_key: event.target.value })}
            data-testid="reason.member_message_key"
          />
        )}
      </Field>
      <KeyPreview value={message} testId="reason.message_preview">
        <div data-testid="reason.message_unknown">
          <Notice tone="warning" title={t('admin.sanctions.message_unknown_title')}>
            {t('admin.sanctions.message_unknown_body', { key: message })}
          </Notice>
        </div>
      </KeyPreview>
      {/* P-1484 (TRX-1259): the text a warning under this reason shows the member (P-1483); the
          same key check as the message's. */}
      <Field
        label={t('admin.sanctions.member_warning_key')}
        requirement={t('admin.common.optional')}
        hint={t('admin.sanctions.member_warning_hint')}
        error={problemOf('member_warning_key')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.member_warning_key}
            maxLength={100}
            className="font-mono"
            onChange={(event) => set({ member_warning_key: event.target.value })}
            data-testid="reason.member_warning_key"
          />
        )}
      </Field>
      <KeyPreview value={warning} testId="reason.warning_preview">
        <div data-testid="reason.warning_unknown">
          <Notice tone="warning" title={t('admin.sanctions.message_unknown_title')}>
            {t('admin.sanctions.message_unknown_body', { key: warning })}
          </Notice>
        </div>
      </KeyPreview>
      <Field
        label={t('admin.sanctions.sort')}
        required
        hint={t('admin.sanctions.sort_hint', { max: SORT_MAX })}
        error={problemOf('sort')}
      >
        {(control) => (
          <TextInput
            {...control}
            inputMode="numeric"
            value={draft.sort}
            frameClassName="w-28"
            onChange={(event) => set({ sort: event.target.value })}
            data-testid="reason.sort"
          />
        )}
      </Field>
      {isNew ? (
        <Tick
          label={t('admin.sanctions.permanent_label')}
          hint={t('admin.sanctions.permanent_hint')}
          checked={draft.is_permanent}
          onChange={() => set({ is_permanent: !draft.is_permanent })}
          testId="reason.permanent"
        />
      ) : (
        <Tick
          label={t('admin.sanctions.active_label')}
          hint={t('admin.sanctions.active_hint')}
          checked={draft.is_active}
          onChange={() => set({ is_active: !draft.is_active })}
          testId="reason.active"
        />
      )}
      <Field
        label={t('admin.sanctions.reason')}
        required
        hint={t('admin.sanctions.reason_hint')}
        error={shown && !reasonOk(reason) ? t('admin.sanctions.reason_invalid') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={2}
            maxLength={2000}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            data-testid="reason.reason"
          />
        )}
      </Field>
      {noChange ? (
        <p role="alert" className="text-body-sm text-error" data-testid="reason.no_change">
          {t('admin.sanctions.problem_no_change')}
        </p>
      ) : null}
      {server && !server.errors.some((error) => error.path in FIELD_LABELS) ? (
        <p role="alert" className="text-body-sm text-error" data-testid="reason.refused">
          {/* P-1021 (C1): a change refused as `illegal_state` is a code an active macro still uses. */}
          {!isNew && server.reason === 'illegal_state'
            ? t('admin.sanctions.reason_in_use')
            : problemMessage(server)}
        </p>
      ) : null}
      {confirming ? (
        <div data-testid="reason.confirm_last">
          <Notice
            live
            tone="warning"
            title={t('admin.sanctions.last_title', { category: categoryLabel(stored!.category) })}
          >
            <p>{t('admin.sanctions.last_body')}</p>
            <div className="mt-2 flex gap-2">
              <Button
                type="button"
                size="compact"
                disabled={actions.busy}
                onClick={() => void send(true)}
                data-testid="reason.confirm_retire"
              >
                {t('admin.sanctions.retire_anyway')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="compact"
                onClick={() => setConfirming(false)}
                data-testid="reason.keep_active"
              >
                {t('admin.sanctions.keep_active')}
              </Button>
            </div>
          </Notice>
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={actions.busy || confirming} data-testid="reason.send">
          {t('admin.sanctions.send_for_approval')}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} data-testid="reason.cancel">
          {t('admin.sanctions.cancel')}
        </Button>
      </div>
    </form>
  );
}

/** A key's English words, or the warning when the bundled catalogue has no such key. */
function KeyPreview({
  value,
  testId,
  children,
}: {
  value: string;
  testId: string;
  children: ReactNode;
}) {
  if (value === '') return null;
  if (!isBundledKey(value)) return <>{children}</>;
  return (
    <p className="text-body-sm text-fg-2" data-testid={testId}>
      {t('admin.sanctions.key_reads', { text: keyText(value) ?? '' })}
    </p>
  );
}

function Tick({
  label,
  hint,
  checked,
  onChange,
  testId,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: () => void;
  testId: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        <input type="checkbox" checked={checked} onChange={onChange} data-testid={testId} />
        {label}
      </label>
      <p className="text-caption text-fg-2">{hint}</p>
    </div>
  );
}
