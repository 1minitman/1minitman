import {
  Button,
  Checkbox,
  Dialog,
  Field,
  Notice,
  Select,
  StatusBadge,
  TextInput,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import {
  ErrorSummary,
  LoadFailed,
  Loading,
  ReasonField,
  SentNotices,
  ViewRequest,
  useSent,
  type SentRequest,
} from '../access/rbac-ui';
import { isStepUpCancelled } from '../auth/step-up';
import {
  MATRIX_ROLES,
  MAX_MATRIX_CHANGES,
  cellId,
  cellText,
  draftOf,
  isReadOnlyKey,
  matrixBody,
  matrixChanges,
  type CellDraft,
  type EntitlementMatrix,
  type MatrixChange,
  type MatrixRole,
} from '../lib/entitlements';
import { t, type MessageKey } from '../lib/i18n';
import { ApiError, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { entitlementMatrixQuery, useMatrixUpdate } from '../revenue/plan-queries';
import { PlanTabs } from '../revenue/plan-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A21 `/revenue/entitlements` (MOD-10-ADM-03, P-1225 under P-1209): the entitlement matrix, every
// key against the five member roles, with its version, under billing.read. Values are words, never
// colour alone: Yes or No, a number, or Unlimited. A `plans.manage` holder on a screen at least
// 1024 px wide edits cells; the changed ones (at most 200) go in one request with a reason, behind
// "Confirm it's you", for a second holder to approve. The daily cap and Spotlight cells are
// read-only here, owned by remote config (GAP-MOD10-92): they are locked and never sent. Below
// 1024 px the matrix is one card per key.

export const Route = createFileRoute('/revenue/entitlements')({ component: Entitlements });

const roleName = (role: MatrixRole) => t(`admin.members.role_${role}` as MessageKey);
const words = () => ({
  yes: t('admin.billing.yes'),
  no: t('admin.plans.no'),
  unlimited: t('admin.plans.unlimited'),
});

function Entitlements() {
  const query = useQuery(entitlementMatrixQuery);
  const { holds } = useHolds();
  const wide = useMediaQuery('(min-width: 1024px)');
  const canEdit = holds('plans.manage') && wide;
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, CellDraft>>(new Map());
  const [asking, setAsking] = useState(false);
  const { sent, add } = useSent();

  const matrix = query.data;
  const { changes, invalid } = matrix
    ? matrixChanges(matrix, drafts)
    : { changes: [], invalid: [] };
  const over = changes.length > MAX_MATRIX_CHANGES;
  // P-1253 (TRX-1027; GAP-MOD10-123): a change to the matrix already waiting for a second admin:
  // said and linked, and no second one is drafted or sent until it is decided.
  const waiting = matrix?.pending_approval_id ?? null;
  const canSend = changes.length > 0 && invalid.length === 0 && !over && waiting === null;

  const stop = () => {
    setEditing(false);
    setDrafts(new Map());
  };
  const actions =
    canEdit && matrix ? (
      editing ? (
        <span className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={stop} data-testid="entitlements.stop">
            {t('admin.plans.stop_editing')}
          </Button>
          <Button
            aria-disabled={!canSend || undefined}
            aria-describedby="entitlements-editing"
            onClick={() => {
              if (canSend) setAsking(true);
            }}
            data-testid="entitlements.send"
          >
            {t('admin.plans.send_changes', { count: changes.length })}
          </Button>
        </span>
      ) : (
        <Button
          disabled={waiting !== null}
          onClick={() => setEditing(true)}
          data-testid="entitlements.edit"
        >
          {t('admin.plans.edit_matrix')}
        </Button>
      )
    ) : undefined;

  const editingText = (): string => {
    if (invalid.length > 0) return t('admin.plans.editing_invalid', { count: invalid.length });
    if (over) return t('admin.plans.editing_over', { max: MAX_MATRIX_CHANGES });
    if (changes.length === 0) return t('admin.plans.editing_none');
    return t('admin.plans.editing_changes', { count: changes.length });
  };

  return (
    <>
      <PageHeader
        title={t('admin.plans.entitlements_title')}
        description={t('admin.plans.entitlements_description')}
        crumbs={breadcrumbsFor('/revenue/entitlements')}
        actions={actions}
      />
      <PlanTabs />
      <SentNotices sent={sent} />
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.plans.matrix_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          {query.data.pending_approval_id ? (
            <div className="mb-4" data-testid="entitlements.waiting">
              <Notice tone="info" title={t('admin.plans.matrix_waiting_title')}>
                <p>{t('admin.plans.waiting_body')}</p>
                <ViewRequest id={query.data.pending_approval_id} />
              </Notice>
            </div>
          ) : null}
          <p className="mb-2 text-body-sm text-fg-2" data-testid="entitlements.version">
            {t('admin.plans.matrix_version', { version: query.data.version })}
          </p>
          <p id="entitlements-read-only" className="mb-4 text-body-sm text-fg-2">
            {t('admin.plans.read_only_note')}
          </p>
          {editing ? (
            <Notice live className="mb-4" title={t('admin.plans.editing_title')}>
              <span id="entitlements-editing" data-testid="entitlements.editing">
                {editingText()}
              </span>
            </Notice>
          ) : null}
          {wide ? (
            <Grid
              matrix={query.data}
              editing={editing}
              drafts={drafts}
              invalid={new Set(invalid)}
              onDraft={(id, draft) => setDrafts((before) => new Map(before).set(id, draft))}
            />
          ) : (
            <Cards matrix={query.data} />
          )}
          {!wide && holds('plans.manage') ? (
            <Notice className="mt-4" title={t('admin.plans.matrix_larger_screen')} />
          ) : null}
          {asking ? (
            <SendDialog
              changes={changes}
              matrix={query.data}
              onClose={() => setAsking(false)}
              onSent={(request) => {
                add([request]);
                setAsking(false);
                stop();
              }}
            />
          ) : null}
        </>
      )}
    </>
  );
}

function ReadOnlyBadge() {
  return (
    <span data-testid="entitlements.read_only">
      <StatusBadge form="outline">{t('admin.plans.read_only')}</StatusBadge>
    </span>
  );
}

function Grid({
  matrix,
  editing,
  drafts,
  invalid,
  onDraft,
}: {
  matrix: EntitlementMatrix;
  editing: boolean;
  drafts: ReadonlyMap<string, CellDraft>;
  invalid: ReadonlySet<string>;
  onDraft: (id: string, draft: CellDraft) => void;
}) {
  return (
    <div className="overflow-auto rounded-sm border border-border">
      <table className="w-full text-body-sm" data-testid="entitlements.table">
        <caption className="sr-only">
          {t('admin.plans.matrix_caption', { count: matrix.entitlements.length })}
        </caption>
        <thead>
          <tr className="border-b border-border-strong">
            <th scope="col" className="px-3 py-2 text-left font-bold text-fg-2">
              {t('admin.plans.column_entitlement')}
            </th>
            {MATRIX_ROLES.map((role) => (
              <th key={role} scope="col" className="px-3 py-2 text-left font-bold text-fg-2">
                {roleName(role)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {matrix.entitlements.map((entitlement) => {
            const locked = isReadOnlyKey(entitlement.key);
            return (
              <tr
                key={entitlement.key}
                className="border-b border-border"
                data-testid="entitlements.row"
                data-key={entitlement.key}
              >
                <th scope="row" className="px-3 py-2 text-left align-top font-normal">
                  <span className="block font-bold">{entitlement.description}</span>
                  <span className="flex flex-wrap items-center gap-1">
                    <span className="font-mono text-caption text-fg-2">{entitlement.key}</span>
                    {locked ? <ReadOnlyBadge /> : null}
                  </span>
                </th>
                {MATRIX_ROLES.map((role) => {
                  const id = cellId(role, entitlement.key);
                  const value = matrix.values[role]?.[entitlement.key];
                  return (
                    <td key={role} className="px-3 py-2 align-top" data-testid="entitlements.cell">
                      {editing && !locked ? (
                        <CellEditor
                          id={id}
                          label={t('admin.plans.cell_label', {
                            entitlement: entitlement.description,
                            role: roleName(role),
                          })}
                          valueType={entitlement.value_type}
                          draft={drafts.get(id) ?? draftOf(entitlement.value_type, value)}
                          changed={drafts.has(id)}
                          invalid={invalid.has(id)}
                          onDraft={(draft) => onDraft(id, draft)}
                        />
                      ) : (
                        <span className="tabular-nums">
                          {cellText(entitlement.value_type, value, words())}
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CellEditor({
  id,
  label,
  valueType,
  draft,
  changed,
  invalid,
  onDraft,
}: {
  id: string;
  label: string;
  valueType: string;
  draft: CellDraft;
  changed: boolean;
  invalid: boolean;
  onDraft: (draft: CellDraft) => void;
}) {
  const inputId = `cell-${id.replace(/[^a-zA-Z0-9]/g, '-')}`;
  if (draft.kind === 'bool') {
    return (
      <label className="inline-flex items-center gap-1">
        <Checkbox
          checked={draft.on}
          aria-label={label}
          onChange={(event) => onDraft({ kind: 'bool', on: event.target.checked })}
          data-testid="entitlements.input"
          data-changed={changed || undefined}
        />
        <span aria-hidden>{draft.on ? t('admin.billing.yes') : t('admin.plans.no')}</span>
      </label>
    );
  }
  return (
    <span className="flex flex-col gap-1">
      <TextInput
        id={inputId}
        inputMode="numeric"
        autoComplete="off"
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${inputId}-error` : undefined}
        disabled={draft.unlimited}
        value={draft.unlimited ? '' : draft.text}
        onChange={(event) => onDraft({ ...draft, text: event.target.value })}
        frameClassName="w-24"
        data-testid="entitlements.input"
        data-changed={changed || undefined}
      />
      {valueType === 'int_or_unlimited' ? (
        <label className="inline-flex items-center gap-1 text-caption">
          <Checkbox
            checked={draft.unlimited}
            aria-label={t('admin.plans.unlimited_label', { label })}
            onChange={(event) => onDraft({ ...draft, unlimited: event.target.checked })}
            data-testid="entitlements.unlimited"
          />
          {t('admin.plans.unlimited')}
        </label>
      ) : null}
      {invalid ? (
        <span id={`${inputId}-error`} className="text-caption text-error">
          {t('admin.plans.error_whole_number')}
        </span>
      ) : null}
    </span>
  );
}

/** Below 1024 px: one card per key, each role and its value, read-only. */
function Cards({ matrix }: { matrix: EntitlementMatrix }) {
  return (
    <ul
      aria-label={t('admin.plans.matrix_caption', { count: matrix.entitlements.length })}
      className="flex flex-col gap-3"
      data-testid="entitlements.cards"
    >
      {matrix.entitlements.map((entitlement) => (
        <li key={entitlement.key} className="rounded-sm border border-border p-4">
          <h2 className="font-bold">{entitlement.description}</h2>
          <p className="flex flex-wrap items-center gap-1">
            <span className="font-mono text-caption text-fg-2">{entitlement.key}</span>
            {isReadOnlyKey(entitlement.key) ? <ReadOnlyBadge /> : null}
          </p>
          <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-body-sm">
            {MATRIX_ROLES.map((role) => (
              <div key={role} className="contents">
                <dt className="text-fg-2">{roleName(role)}</dt>
                <dd className="tabular-nums">
                  {cellText(
                    entitlement.value_type,
                    matrix.values[role]?.[entitlement.key],
                    words(),
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** The changes, from → to, then the reason and an optional approver; one request. */
function SendDialog({
  changes,
  matrix,
  onClose,
  onSent,
}: {
  changes: readonly (MatrixChange & { from: unknown })[];
  matrix: EntitlementMatrix;
  onClose: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const { me } = useHolds();
  const { admins, allowed: canName } = useAdminNames();
  const [reason, setReason] = useState('');
  const [approverId, setApproverId] = useState('');
  const [shown, setShown] = useState(false);
  const [failure, setFailure] = useState<string>();
  const update = useMatrixUpdate();
  const { focusInvalid } = useInvalidSubmit();
  const length = [...reason.trim()].length;
  const reasonError =
    length < LIMITS.reason.min || length > LIMITS.reason.max
      ? t('admin.billing.reason_error')
      : undefined;
  const approvers = admins.filter(
    (admin) => admin.status === 'active' && admin.id !== me?.admin.id,
  );
  const typeOf = new Map(matrix.entitlements.map((e) => [e.key, e]));
  const show = (key: string, value: unknown) =>
    cellText(typeOf.get(key)?.value_type ?? '', value, words());

  const send = () => {
    setShown(true);
    setFailure(undefined);
    if (reasonError) {
      focusInvalid();
      return;
    }
    update
      .run(matrixBody(changes, reason, approverId))
      .then(onSent)
      .catch((error: unknown) => {
        if (isStepUpCancelled(error)) return;
        if (error instanceof ApiError && error.problem.status === 0) {
          setFailure(t('admin.billing.no_answer'));
          return;
        }
        const problem = problemOf(error);
        setFailure(
          problem.readOnlyKeys && problem.readOnlyKeys.length > 0
            ? t('admin.plans.refused_read_only', { keys: problem.readOnlyKeys.join(', ') })
            : problemMessage(problem),
        );
      });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !update.busy) onClose();
      }}
      title={t('admin.plans.send_title', { count: changes.length })}
      description={t('admin.plans.approval_note')}
      closeLabel={t('admin.common.close')}
      data-testid="entitlements.dialog"
      footer={
        <>
          <Button variant="secondary" disabled={update.busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button loading={update.busy} onClick={send} data-testid="entitlements.confirm">
            {t('admin.plans.send')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <ErrorSummary
          focused
          errors={shown && reasonError ? [{ id: 'matrix-reason', message: reasonError }] : []}
        />
        <table className="w-full text-body-sm" data-testid="entitlements.summary">
          <caption className="mb-1 text-left font-bold">{t('admin.plans.summary_caption')}</caption>
          <thead>
            <tr className="border-b border-border-strong text-left text-fg-2">
              <th scope="col" className="py-1 pr-3">
                {t('admin.plans.column_entitlement')}
              </th>
              <th scope="col" className="py-1 pr-3">
                {t('admin.plans.column_member_role')}
              </th>
              <th scope="col" className="py-1">
                {t('admin.plans.column_change')}
              </th>
            </tr>
          </thead>
          <tbody>
            {changes.map((change) => (
              <tr key={cellId(change.role, change.key)} className="border-b border-border">
                <td className="py-1 pr-3 font-mono">{change.key}</td>
                <td className="py-1 pr-3">{roleName(change.role)}</td>
                <td className="py-1 tabular-nums">
                  {t('admin.plans.from_to', {
                    from: show(change.key, change.from),
                    to: show(change.key, change.value),
                  })}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {canName ? (
          <Field
            id="matrix-approver"
            label={t('admin.plans.field_approver')}
            hint={t('admin.plans.approver_hint')}
          >
            {(control) => (
              <Select
                {...control}
                value={approverId}
                onChange={(event) => setApproverId(event.target.value)}
                data-testid="entitlements.approver"
              >
                <option value="">{t('admin.plans.approver_any')}</option>
                {approvers.map((admin) => (
                  <option key={admin.id} value={admin.id}>
                    {admin.display_name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        ) : null}
        <ReasonField
          id="matrix-reason"
          value={reason}
          onChange={setReason}
          error={shown ? reasonError : undefined}
        />
        {failure ? (
          <div data-testid="entitlements.refusal">
            <Notice tone="error" title={failure} />
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
