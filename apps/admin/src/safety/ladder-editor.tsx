import { RESTRICTION_SCOPES } from '@1minitman/contracts';
import {
  Button,
  Field,
  Notice,
  Select,
  TextArea,
  TextInput,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useState } from 'react';
import { ViewRequest, type SentRequest } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { problemMessage, type ApiProblem } from '../lib/problem';
import {
  LADDER_MAX_STEPS,
  SANCTION_CATEGORIES,
  changedCategories,
  draftFromLadder,
  hasDuration,
  hasScope,
  ladderDraftProblems,
  ladderPathOf,
  reasonOk,
  type LadderDraft,
  type LadderFormProblem,
  type LadderStepAction,
  type AdminSanctionsLadder,
  type SanctionCategory,
  type StepDraft,
} from '../lib/sanctions';
import { useSanctionActions } from './sanction-actions';
import {
  categoryLabel,
  ladderProblemText,
  scopeLabel,
  serverFieldText,
  stepActionLabel,
} from './sanction-labels';

const STEP_ACTIONS: readonly LadderStepAction[] = ['warn', 'restrict', 'suspend', 'ban'];

// A16's ladder editor (MOD-09-ADM-03 part b, P-0794; rules 26–27; coordinator, 22 Dec 2026). Every
// category with its look-back and steps, in order. Rule 27's problems (the shared check the API
// runs) show where they are as the ladder is edited, so a seeded category with no steps says so
// from the start (GAP-MOD09-13). The whole ladder is sent for approval with the version read.
// P-1204 (GAP-MOD09-93): while a change waits for approval, the page says so, links to it and
// sends no second one; the approval engine still refuses one that another change overtook.

export function LadderEditor({
  ladder,
  onSent,
  onReload,
}: {
  ladder: AdminSanctionsLadder;
  onSent: (request: SentRequest) => void;
  onReload: () => void;
}) {
  const actions = useSanctionActions();
  const [draft, setDraft] = useState<LadderDraft>(() => draftFromLadder(ladder));
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [stale, setStale] = useState(false);
  const [server, setServer] = useState<ApiProblem | undefined>();
  const problems = ladderDraftProblems(draft);
  const changed = changedCategories(draft, ladder);
  const waiting = ladder.pending_approval_id;

  const setCategory = (
    category: SanctionCategory,
    next: Partial<LadderDraft[SanctionCategory]>,
  ) => {
    setServer(undefined);
    setDraft((current) => ({ ...current, [category]: { ...current[category], ...next } }));
  };
  const setSteps = (category: SanctionCategory, steps: StepDraft[]) =>
    setCategory(category, { steps });

  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const send = async () => {
    setShown(true);
    setServer(undefined);
    if (waiting) return;
    if (problems.length > 0 || changed.length === 0 || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    const outcome = await actions.changeLadder(ladder, draft, reason);
    if (outcome.kind === 'sent') {
      setReason('');
      setShown(false);
      onSent(outcome.request);
    } else if (outcome.kind === 'stale') setStale(true);
    else if (outcome.kind === 'invalid' || outcome.kind === 'refused') setServer(outcome.problem);
  };

  const serverAt = (category: SanctionCategory, step?: number) =>
    (server?.errors ?? [])
      .filter((error) => {
        const at = ladderPathOf(error.path);
        return at !== null && at.category === category && at.step === step;
      })
      .map((error) => serverFieldText(error.code, categoryLabel(category)));
  const unplaced = server && !server.errors.some((error) => ladderPathOf(error.path) !== null);

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      data-testid="ladder.form"
    >
      {stale ? (
        <div data-testid="ladder.stale">
          <Notice live tone="warning" title={t('admin.sanctions.ladder_stale')}>
            <Button variant="secondary" size="compact" type="button" onClick={onReload}>
              {t('admin.sanctions.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      <p className="text-body-sm text-fg-2">
        {t('admin.sanctions.ladder_intro', { version: ladder.version })}
      </p>
      <div className="grid gap-4 xl:grid-cols-2">
        {SANCTION_CATEGORIES.map((category) => (
          <CategoryEditor
            key={category}
            category={category}
            value={draft[category]}
            problems={problems.filter((problem) => problem.category === category)}
            serverAt={(step) => serverAt(category, step)}
            changed={changed.includes(category)}
            onLookback={(lookback) => setCategory(category, { lookback })}
            onSteps={(steps) => setSteps(category, steps)}
          />
        ))}
      </div>
      <section
        className="flex flex-col gap-3 rounded-md border border-border p-4"
        data-testid="ladder.send_panel"
      >
        <h2 className="text-heading-sm font-bold">{t('admin.sanctions.ladder_send_title')}</h2>
        {waiting ? (
          <div data-testid="ladder.waiting">
            <Notice tone="info" title={t('admin.sanctions.ladder_waiting_title')}>
              <p>{t('admin.sanctions.ladder_waiting_body')}</p>
              <ViewRequest id={waiting} />
            </Notice>
          </div>
        ) : null}
        <p className="text-body-sm" data-testid="ladder.changed">
          {changed.length === 0
            ? t('admin.sanctions.ladder_unchanged')
            : t('admin.sanctions.ladder_changed', {
                categories: changed.map(categoryLabel).join(', '),
              })}
        </p>
        {problems.length > 0 ? (
          <p className="text-body-sm text-error" role="alert" data-testid="ladder.problems">
            {t('admin.sanctions.ladder_problems', { count: problems.length })}
          </p>
        ) : null}
        <p className="text-body-sm text-fg-2">{t('admin.sanctions.approval_note')}</p>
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
              data-testid="ladder.reason"
            />
          )}
        </Field>
        {unplaced ? (
          <p role="alert" className="text-body-sm text-error" data-testid="ladder.refused">
            {problemMessage(server)}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            disabled={
              actions.busy || waiting !== null || changed.length === 0 || problems.length > 0
            }
            data-testid="ladder.send"
          >
            {t('admin.sanctions.send_for_approval')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={changed.length === 0}
            onClick={() => {
              setServer(undefined);
              setDraft(draftFromLadder(ladder));
            }}
            data-testid="ladder.discard"
          >
            {t('admin.sanctions.discard')}
          </Button>
        </div>
      </section>
    </form>
  );
}

function CategoryEditor({
  category,
  value,
  problems,
  serverAt,
  changed,
  onLookback,
  onSteps,
}: {
  category: SanctionCategory;
  value: LadderDraft[SanctionCategory];
  problems: LadderFormProblem[];
  serverAt: (step?: number) => string[];
  changed: boolean;
  onLookback: (lookback: string) => void;
  onSteps: (steps: StepDraft[]) => void;
}) {
  const own = [
    ...problems
      .filter((problem) => problem.step === undefined && problem.code !== 'lookback_invalid')
      .map(ladderProblemText),
    ...serverAt(undefined),
  ];
  const lookbackProblem = problems.find((problem) => problem.code === 'lookback_invalid');
  const setStep = (index: number, next: Partial<StepDraft>) =>
    onSteps(value.steps.map((step, at) => (at === index ? { ...step, ...next } : step)));
  const move = (index: number, by: -1 | 1) => {
    const steps = [...value.steps];
    const [step] = steps.splice(index, 1);
    steps.splice(index + by, 0, step!);
    onSteps(steps);
  };
  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      data-testid={`ladder.category.${category}`}
      aria-labelledby={`ladder-${category}`}
    >
      {/* P-1080 (TRX-856): an h2 like the send panel's, so no level is skipped under the h1. */}
      <h2 id={`ladder-${category}`} className="flex items-center gap-2 font-bold">
        {categoryLabel(category)}
        <span className="font-mono text-caption text-fg-2">{category}</span>
        {changed ? (
          <span className="text-caption text-warning" data-testid="ladder.category_changed">
            {t('admin.sanctions.changed')}
          </span>
        ) : null}
      </h2>
      <Field
        label={t('admin.sanctions.lookback')}
        hint={t('admin.sanctions.lookback_hint')}
        error={lookbackProblem ? ladderProblemText(lookbackProblem) : undefined}
      >
        {(control) => (
          <TextInput
            {...control}
            inputMode="numeric"
            value={value.lookback}
            frameClassName="w-32"
            onChange={(event) => onLookback(event.target.value)}
            data-testid="ladder.lookback"
          />
        )}
      </Field>
      {value.steps.length === 0 ? (
        <p className="text-body-sm text-fg-2" data-testid="ladder.no_steps">
          {t('admin.sanctions.no_steps')}
        </p>
      ) : (
        <ol className="flex flex-col gap-3">
          {value.steps.map((step, index) => {
            const stepProblems = [
              ...problems
                .filter((problem) => problem.step === index && problem.code !== 'duration_invalid')
                .map(ladderProblemText),
              ...serverAt(index),
            ];
            const durationProblem = problems.find(
              (problem) => problem.step === index && problem.code === 'duration_invalid',
            );
            return (
              <li
                key={index}
                className="flex flex-col gap-2 rounded-md bg-surface p-3"
                data-testid="ladder.step"
              >
                <div className="flex flex-wrap items-end gap-3">
                  <span className="pb-2 font-bold">
                    {t('admin.sanctions.step', { number: index + 1 })}
                  </span>
                  <Field label={t('admin.sanctions.step_action')}>
                    {(control) => (
                      <Select
                        {...control}
                        value={step.action}
                        frameClassName="w-36"
                        onChange={(event) =>
                          setStep(index, { action: event.target.value as LadderStepAction })
                        }
                        data-testid="ladder.step_action"
                      >
                        {STEP_ACTIONS.map((action) => (
                          <option key={action} value={action}>
                            {stepActionLabel(action)}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  {hasDuration(step.action) ? (
                    <Field
                      label={t('admin.case_decide.duration')}
                      hint={t('admin.sanctions.duration_hint')}
                      error={durationProblem ? ladderProblemText(durationProblem) : undefined}
                    >
                      {(control) => (
                        <TextInput
                          {...control}
                          inputMode="numeric"
                          value={step.duration}
                          frameClassName="w-32"
                          onChange={(event) => setStep(index, { duration: event.target.value })}
                          data-testid="ladder.step_duration"
                        />
                      )}
                    </Field>
                  ) : null}
                  <div className="flex gap-1 pb-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="compact"
                      disabled={index === 0}
                      aria-label={t('admin.sanctions.move_up', { number: index + 1 })}
                      onClick={() => move(index, -1)}
                      data-testid="ladder.step_up"
                    >
                      ↑
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="compact"
                      disabled={index === value.steps.length - 1}
                      aria-label={t('admin.sanctions.move_down', { number: index + 1 })}
                      onClick={() => move(index, 1)}
                      data-testid="ladder.step_down"
                    >
                      ↓
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="compact"
                      aria-label={t('admin.sanctions.remove_step', { number: index + 1 })}
                      onClick={() => onSteps(value.steps.filter((_, at) => at !== index))}
                      data-testid="ladder.step_remove"
                    >
                      {t('admin.sanctions.remove')}
                    </Button>
                  </div>
                </div>
                {hasScope(step.action) ? (
                  <fieldset className="flex flex-col gap-1" data-testid="ladder.step_scope">
                    <legend className="text-body-sm font-bold">
                      {t('admin.case_decide.scope')}
                    </legend>
                    <p className="text-caption text-fg-2">{t('admin.case_decide.scope_hint')}</p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                      {RESTRICTION_SCOPES.map((scope) => (
                        <label key={scope} className="inline-flex items-center gap-2 text-body-sm">
                          <input
                            type="checkbox"
                            checked={step.scope.includes(scope)}
                            onChange={() =>
                              setStep(index, {
                                scope: step.scope.includes(scope)
                                  ? step.scope.filter((item) => item !== scope)
                                  : [...step.scope, scope],
                              })
                            }
                            data-testid={`ladder.scope.${scope}`}
                          />
                          {scopeLabel(scope)}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ) : null}
                {stepProblems.map((text) => (
                  <p
                    key={text}
                    className="text-body-sm text-error"
                    role="alert"
                    data-testid="ladder.step_problem"
                  >
                    {text}
                  </p>
                ))}
              </li>
            );
          })}
        </ol>
      )}
      {own.map((text) => (
        <p
          key={text}
          className="text-body-sm text-error"
          role="alert"
          data-testid="ladder.category_problem"
        >
          {text}
        </p>
      ))}
      <div>
        <Button
          type="button"
          variant="secondary"
          size="compact"
          disabled={value.steps.length >= LADDER_MAX_STEPS}
          onClick={() => onSteps([...value.steps, { action: 'warn', duration: '', scope: [] }])}
          data-testid="ladder.add_step"
        >
          {t('admin.sanctions.add_step')}
        </Button>
      </div>
    </section>
  );
}
