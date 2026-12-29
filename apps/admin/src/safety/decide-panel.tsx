import { CASE_DECISIONS, RESTRICTION_SCOPES } from '@1minitman/contracts';
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Notice,
  Select,
  TextArea,
  TextInput,
  useGroupError,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ErrorSummary, LoadFailed, Loading } from '../access/rbac-ui';
import {
  APPROVAL_DECISIONS,
  decideBody,
  draftFromMacro,
  draftProblems,
  emptyDraft,
  fillNote,
  isOpenEnded,
  ladderSuggestion,
  leavesLadder,
  macroUsable,
  MEMBER_DECISIONS,
  NOTE_MAX,
  OFF_LADDER_MAX,
  offeredDecisions,
  reasonsFor,
  suggestionDraft,
  TIMED_DECISIONS,
  type AdminCaseDetail,
  type CaseDecision,
  type DecideDraft,
  type LadderSuggestion,
  type SafetyMacro,
} from '../lib/case-decide';
import { t, type MessageKey } from '../lib/i18n';
import { LIMITS } from '../lib/rbac';
import { useCaseDecide, type DecideRefused } from './case-decide';
import { caseLadderQuery, caseMacrosQuery, caseReasonsQuery } from './case-queries';

// A14's decide panel (MOD-09-ADM-01b, P-0789): on the reviewer's own claimed case only. The
// form is on the page; "Decide" opens the confirmation, where the reviewer types their own reason
// (never prefilled, coordinator 21 Dec 2026). P-1200 (GAP-MOD09-89): the ladder's suggestion for
// the chosen reason is shown, and a decision off it asks why in the confirmation before it is
// sent. A refusal off the ladder (its read failed, or it moved on) keeps the dialog open and asks
// why, so the typed reason is not lost.

const decisionLabel = (decision: CaseDecision) =>
  t(`admin.case_decide.decision_${decision}` as MessageKey);

/** A ladder step in words: "Restrict for 24 h", "Warn". */
const stepLabel = ({ step }: LadderSuggestion) =>
  step.duration_hours
    ? t('admin.case_decide.ladder_step_hours', {
        decision: decisionLabel(step.action),
        hours: step.duration_hours,
      })
    : decisionLabel(step.action);

export function DecidePanel({ item }: { item: AdminCaseDetail }) {
  const reasonsQuery = useQuery(caseReasonsQuery());
  const macrosQuery = useQuery(caseMacrosQuery(item.kind));
  const ladderQuery = useQuery(caseLadderQuery(item.id));
  const navigate = useNavigate();
  const [draft, setDraft] = useState<DecideDraft>(emptyDraft);
  const [confirming, setConfirming] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  // A new confirmation each time it opens: its reason field starts empty.
  const [round, setRound] = useState(0);
  // P-1021 (X8): the fields the API refused (422 `validation`), under each until the form changes.
  const [refused, setRefused] = useState<DecideRefused>({});
  const { decide, busy } = useCaseDecide(item.id);
  // P-1079 (TRX-855): a refused Decide lists what to fix and moves focus to that list; a refused
  // confirmation moves focus to its own field to fix. The scope's error is tied to its group.
  const { scopeRef: pageScope, focusInvalid: focusPageInvalid } = useInvalidSubmit<HTMLElement>();
  const { focusInvalid: focusDialogInvalid } = useInvalidSubmit();
  const scopeError = useGroupError(refused.scope);

  if (reasonsQuery.isPending) return <Loading />;
  if (reasonsQuery.isError) {
    return (
      <LoadFailed
        title={t('admin.case_decide.reasons_failed')}
        error={reasonsQuery.error}
        onRetry={() => void reasonsQuery.refetch()}
      />
    );
  }
  const reasons = reasonsQuery.data.items;
  // P-0872: a chargeback review case's suggestion, when it still applies and this reviewer's
  // reasons offer it (coordinator, 23 Dec 2026): the decision and reason code only.
  const suggested = suggestionDraft(item, reasons);
  const decisions = offeredDecisions(reasons, CASE_DECISIONS);
  const allowed = reasonsFor(reasons, draft.decision);
  const chosen = allowed.find((reason) => reason.code === draft.reasonCode);
  // P-1200: off the ladder's suggestion, the confirmation asks why before anything is sent.
  const suggestion = ladderSuggestion(ladderQuery.data, draft);
  const leaves = leavesLadder(draft, suggestion);
  const asked: DecideDraft = leaves ? { ...draft, needsOffLadder: true } : draft;
  const problems = draftProblems(asked, reasons);
  const shown = (problem: (typeof problems)[number]) => showErrors && problems.includes(problem);
  // Anything the ladder judges changed: decide says again whether it leaves the ladder.
  const set = (patch: Partial<DecideDraft>) => {
    setRefused({});
    setDraft((current) => ({ ...current, ...patch, needsOffLadder: false, offLadderReason: '' }));
  };
  const decision = draft.decision;
  const reasonCodeError = shown('reason_code')
    ? t('admin.case_decide.choose_reason')
    : shown('no_member_message')
      ? t('admin.case_decide.no_member_message')
      : undefined;
  const summary = [
    ...(shown('decision')
      ? [{ id: 'case-decide-decision', message: t('admin.case_decide.choose_decision') }]
      : []),
    ...(reasonCodeError ? [{ id: 'case-decide-reason-code', message: reasonCodeError }] : []),
    ...(shown('duration')
      ? [{ id: 'case-decide-duration', message: t('admin.case_decide.duration_invalid') }]
      : []),
    ...(shown('note')
      ? [
          {
            id: 'case-decide-note',
            message: t('admin.case_decide.note_too_long', { max: NOTE_MAX }),
          },
        ]
      : []),
  ];

  const send = async (adminReason: string) => {
    if (problems.length > 0) {
      setShowErrors(true);
      focusDialogInvalid();
      return;
    }
    setRefused({});
    const outcome = await decide(
      decideBody(asked, reasons, adminReason, ladderQuery.data?.ladder_version),
    );
    if (typeof outcome === 'object') {
      // P-1021 (X8): a refused reason stays in the dialog with what was typed; a refused length,
      // scope or reason code is on the page, so the dialog closes onto it, the form kept.
      setRefused(outcome.invalid);
      const onPage = Object.keys(outcome.invalid).some((field) => field !== 'reason');
      if (onPage) setConfirming(false);
      return;
    }
    if (outcome === 'off_ladder') {
      setDraft((current) => ({ ...current, needsOffLadder: true }));
      setShowErrors(false);
      return;
    }
    if (outcome === 'kept' || outcome === 'cancelled') return;
    setConfirming(false);
    setDraft(emptyDraft());
    setShowErrors(false);
    if (outcome === 'decided') void navigate({ to: '/safety/cases' });
  };

  return (
    <section
      ref={pageScope}
      aria-labelledby="case-decide-heading"
      className="mt-4 rounded-md border border-border p-4"
      data-testid="case_decide.panel"
    >
      <h2 id="case-decide-heading" className="mb-3 text-heading-sm">
        {t('admin.case_decide.heading')}
      </h2>
      <div className={summary.length > 0 ? 'mb-3' : undefined}>
        <ErrorSummary errors={summary} focused />
      </div>
      {suggested ? (
        <div className="mb-3">
          <Button
            variant="secondary"
            size="compact"
            onClick={() => {
              setShowErrors(false);
              setDraft(suggested);
            }}
            data-testid="case_decide.use_suggestion"
          >
            {t('admin.case_decide.use_suggestion')}
          </Button>
          <p className="mt-1 text-caption text-fg-2">
            {t('admin.case_decide.use_suggestion_hint')}
          </p>
        </div>
      ) : null}
      <MacroPicker
        macros={macrosQuery.data?.items ?? []}
        failed={macrosQuery.isError}
        chosen={draft.macroId}
        usable={(macro) => macroUsable(macro, reasons)}
        onPick={(macro) => {
          setShowErrors(false);
          setDraft(
            draftFromMacro(
              macro,
              fillNote(
                macro.note_template ?? '',
                {
                  nickname: item.subject.nickname,
                  erased: item.subject.erased,
                  publicRef: item.report?.public_ref ?? null,
                },
                t('admin.cases.erased'),
              ),
            ),
          );
        }}
      />
      <div className="grid gap-3 md:grid-cols-2">
        <Field
          id="case-decide-decision"
          label={t('admin.case_decide.decision')}
          requirement={t('admin.common.required')}
          required
          error={shown('decision') ? t('admin.case_decide.choose_decision') : undefined}
        >
          {(control) => (
            <Select
              {...control}
              value={decision}
              onChange={(event) => {
                const next = event.target.value as CaseDecision | '';
                const keep = reasonsFor(reasons, next).some((r) => r.code === draft.reasonCode);
                // A macro is for its own decision (GAP-MOD09-76): another decision drops it.
                set({
                  decision: next,
                  macroId: null,
                  macroMessageKey: null,
                  ...(keep ? {} : { reasonCode: '' }),
                });
              }}
              data-testid="case_decide.decision"
            >
              <option value="">{t('admin.case_decide.choose')}</option>
              {decisions.map((option) => (
                <option key={option} value={option}>
                  {decisionLabel(option)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          id="case-decide-reason-code"
          label={t('admin.case_decide.reason_code')}
          requirement={t('admin.common.required')}
          required
          hint={decision === '' ? t('admin.case_decide.reason_code_hint') : undefined}
          error={reasonCodeError ?? refused.reason_code}
        >
          {(control) => (
            <Select
              {...control}
              value={draft.reasonCode}
              disabled={decision === ''}
              onChange={(event) => set({ reasonCode: event.target.value })}
              data-testid="case_decide.reason_code"
            >
              <option value="">{t('admin.case_decide.choose')}</option>
              {allowed.map((reason) => (
                <option key={reason.code} value={reason.code}>
                  {reason.code}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      {decision !== '' && MEMBER_DECISIONS.has(decision) && chosen ? (
        <p className="mt-2 text-body-sm text-fg-2" data-testid="case_decide.member_message">
          {(draft.macroMessageKey ?? chosen.member_message_key)
            ? t('admin.case_decide.member_message', {
                key: draft.macroMessageKey ?? chosen.member_message_key ?? '',
              })
            : t('admin.case_decide.no_member_message')}
        </p>
      ) : null}
      {decision !== '' && MEMBER_DECISIONS.has(decision) && chosen ? (
        ladderQuery.isError ? (
          <p className="mt-2 text-body-sm text-fg-2" data-testid="case_decide.ladder_failed">
            {t('admin.case_decide.ladder_failed')}
          </p>
        ) : suggestion ? (
          <div className="mt-2 text-body-sm" data-testid="case_decide.ladder">
            <p>
              {t('admin.case_decide.ladder_suggests', {
                step: stepLabel(suggestion),
                prior: suggestion.prior,
              })}
            </p>
            {leaves ? (
              <p className="font-bold" data-testid="case_decide.ladder_leaves">
                {t('admin.case_decide.ladder_leaves')}
              </p>
            ) : null}
          </div>
        ) : null
      ) : null}
      {decision !== '' && TIMED_DECISIONS.has(decision) ? (
        <div className="mt-3 max-w-xs">
          <Field
            id="case-decide-duration"
            label={t('admin.case_decide.duration')}
            requirement={t('admin.common.optional')}
            hint={t('admin.case_decide.duration_hint')}
            error={shown('duration') ? t('admin.case_decide.duration_invalid') : refused.duration}
          >
            {(control) => (
              <TextInput
                {...control}
                inputMode="numeric"
                value={draft.durationHours}
                onChange={(event) => set({ durationHours: event.target.value })}
                data-testid="case_decide.duration"
              />
            )}
          </Field>
        </div>
      ) : null}
      {decision === 'restrict' ? (
        <fieldset className="mt-3" {...scopeError.group} data-testid="case_decide.scope">
          <legend className="text-body-sm font-bold">{t('admin.case_decide.scope')}</legend>
          <p className="text-body-sm text-fg-2">{t('admin.case_decide.scope_hint')}</p>
          {refused.scope ? (
            <p
              id={scopeError.errorId}
              className="text-body-sm font-bold text-error"
              data-testid="case_decide.scope_error"
            >
              {refused.scope}
            </p>
          ) : null}
          {RESTRICTION_SCOPES.map((scope) => (
            <label key={scope} className="flex items-center gap-1 text-body-sm">
              <Checkbox
                checked={draft.scope.includes(scope)}
                onChange={(event) =>
                  set({
                    scope: event.target.checked
                      ? RESTRICTION_SCOPES.filter((s) => s === scope || draft.scope.includes(s))
                      : draft.scope.filter((s) => s !== scope),
                  })
                }
                data-testid={`case_decide.scope-${scope}`}
              />
              {t(`admin.case_decide.scope_${scope}` as MessageKey)}
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="mt-3">
        <Field
          id="case-decide-note"
          label={t('admin.case_decide.note')}
          requirement={t('admin.common.optional')}
          hint={t('admin.case_decide.note_hint')}
          counter={{ value: draft.note, max: NOTE_MAX }}
          error={
            shown('note') ? t('admin.case_decide.note_too_long', { max: NOTE_MAX }) : undefined
          }
        >
          {(control) => (
            <TextArea
              {...control}
              rows={3}
              value={draft.note}
              onChange={(event) =>
                setDraft((current) => ({ ...current, note: event.target.value }))
              }
              data-testid="case_decide.note"
            />
          )}
        </Field>
      </div>
      <div className="mt-4">
        <Button
          onClick={() => {
            const blocking = problems.filter((problem) => problem !== 'off_ladder');
            if (blocking.length > 0) {
              setShowErrors(true);
              focusPageInvalid();
              return;
            }
            setShowErrors(false);
            setRefused((current) => ({ ...current, reason: undefined }));
            setRound((n) => n + 1);
            setConfirming(true);
          }}
          data-testid="case_decide.open"
        >
          {t('admin.case_decide.decide')}
        </Button>
      </div>
      <ConfirmDialog
        key={round}
        open={confirming}
        onOpenChange={(next) => {
          if (!next && !busy) {
            setConfirming(false);
            setDraft((current) => ({ ...current, needsOffLadder: false, offLadderReason: '' }));
          }
        }}
        title={decision === '' ? '' : decisionLabel(decision)}
        description={
          decision === ''
            ? ''
            : t('admin.case_decide.confirm_body', {
                decision: decisionLabel(decision),
                code: draft.reasonCode,
              })
        }
        {...(decision !== '' && APPROVAL_DECISIONS.has(decision)
          ? { note: t('admin.rbac.approval_note') }
          : {})}
        destructive={decision !== '' && MEMBER_DECISIONS.has(decision)}
        reason={{
          label: t('admin.case_decide.admin_reason'),
          requirement: t('admin.case_decide.admin_reason_requirement'),
          minLength: LIMITS.reason.min,
          maxLength: LIMITS.reason.max,
          tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
          tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
        }}
        labels={{
          confirm:
            decision !== '' && APPROVAL_DECISIONS.has(decision)
              ? t('admin.rbac.send_for_approval')
              : decision === ''
                ? ''
                : decisionLabel(decision),
          cancel: t('admin.common.cancel'),
        }}
        busy={busy}
        onConfirm={(reason) => void send(reason)}
      >
        {isOpenEnded(draft) ? (
          <div className="mb-3" data-testid="case_decide.open_ended">
            <Notice live tone="warning" title={t('admin.case_decide.open_ended_title')}>
              {t('admin.case_decide.open_ended_body', {
                decision: decision === '' ? '' : decisionLabel(decision),
              })}
            </Notice>
          </div>
        ) : null}
        {refused.reason ? (
          <p
            role="alert"
            className="mb-3 text-body-sm font-bold text-error"
            data-testid="case_decide.reason_refused"
          >
            {refused.reason}
          </p>
        ) : null}
        {asked.needsOffLadder ? (
          <div data-testid="case_decide.off_ladder_block">
            <Notice live tone="warning" title={t('admin.case_decide.off_ladder_title')}>
              {leaves && suggestion && !draft.needsOffLadder
                ? t('admin.case_decide.off_ladder_ahead_body', { step: stepLabel(suggestion) })
                : t('admin.case_decide.off_ladder_body')}
            </Notice>
            <Field
              label={t('admin.case_decide.off_ladder')}
              requirement={t('admin.common.required')}
              required
              counter={{ value: draft.offLadderReason, max: OFF_LADDER_MAX }}
              error={shown('off_ladder') ? t('admin.case_decide.off_ladder_missing') : undefined}
            >
              {(control) => (
                <TextArea
                  {...control}
                  rows={3}
                  value={draft.offLadderReason}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, offLadderReason: event.target.value }))
                  }
                  data-testid="case_decide.off_ladder"
                />
              )}
            </Field>
          </div>
        ) : null}
      </ConfirmDialog>
    </section>
  );
}

/**
 * P-0790: the case kind's active safety macros. A macro fills the form; the reviewer checks it and
 * still types their own reason. One whose reason no longer allows its decision is shown, off.
 */
function MacroPicker({
  macros,
  failed,
  chosen,
  usable,
  onPick,
}: {
  macros: readonly SafetyMacro[];
  failed: boolean;
  chosen: string | null;
  usable: (macro: SafetyMacro) => boolean;
  onPick: (macro: SafetyMacro) => void;
}) {
  if (failed) {
    return (
      <p className="mb-3 text-body-sm text-fg-2" data-testid="case_decide.macros_failed">
        {t('admin.case_decide.macros_failed')}
      </p>
    );
  }
  if (macros.length === 0) return null;
  const off = macros.filter((macro) => !usable(macro));
  return (
    <div className="mb-3 max-w-md">
      <Field
        label={t('admin.case_decide.macro')}
        requirement={t('admin.common.optional')}
        hint={t('admin.case_decide.macro_hint')}
      >
        {(control) => (
          <Select
            {...control}
            value={chosen ?? ''}
            onChange={(event) => {
              const macro = macros.find((m) => m.id === event.target.value);
              if (macro && usable(macro)) onPick(macro);
            }}
            data-testid="case_decide.macro"
          >
            <option value="">{t('admin.case_decide.no_macro')}</option>
            {macros.map((macro) => (
              <option key={macro.id} value={macro.id} disabled={!usable(macro)}>
                {macro.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {off.length > 0 ? (
        <p className="mt-1 text-body-sm text-fg-2" data-testid="case_decide.macros_off">
          {t('admin.case_decide.macros_off', { names: off.map((macro) => macro.name).join(', ') })}
        </p>
      ) : null}
    </div>
  );
}
