import { ABUSE_RULE_SURFACES, APP_LOCALES, RULE_ACTIONS, RULE_KINDS } from '@1minitman/contracts';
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
import { ViewRequest, type SentRequest } from '../access/rbac-ui';
import {
  KEY_PATTERN,
  NAME_MAX,
  SAMPLE_MAX,
  canAutoRestrict,
  draftProblems,
  hasPattern,
  isPatternPath,
  reasonOk,
  sampleOk,
  serverPatternProblem,
  type AbuseRule,
  type AbuseRuleTestResult,
  type RuleDraft,
  type RuleField,
  type RuleLocale,
  type RuleSurface,
} from '../lib/abuse-rules';
import { t, type MessageKey } from '../lib/i18n';
import { problemMessage, type ApiProblem } from '../lib/problem';
import { useRuleActions } from './rule-actions';
import {
  ruleActionLabel,
  ruleKindLabel,
  ruleProblemText,
  serverFieldText,
  testOutcomeLabel,
} from './rule-labels';

/** Each field's name, for a server refusal shown under it. */
const FIELD_LABELS: Record<RuleField, MessageKey> = {
  key: 'admin.rules.key',
  name: 'admin.rules.name',
  pattern: 'admin.rules.pattern',
  applies_to: 'admin.rules.surfaces',
  action: 'admin.rules.column_action',
  window_seconds: 'admin.rules.window_seconds',
  count: 'admin.rules.count',
  min_score: 'admin.rules.min_score',
  locales: 'admin.rules.locales',
};

// A17's rule editor and dry run (MOD-09-ADM-04, P-0792; rules 28–31; coordinator, 22 Dec 2026).
// One form for a new rule and a change: every save is an approval request, and while one is
// waiting no other change is offered (Q2). Rule 29's check runs here, as the API runs it, before
// anything is sent; a server refusal of the pattern shows its reason and position the same way
// (P-1206, TRX-980), or the field code's text when the server gives neither. The dry run is offered on a stored rule only (Q1, GAP-MOD09-90); its sample is
// sent once and never kept, and no matched text is shown (rule 31).

export function RuleForm({
  rule,
  draft,
  onDraft,
  onSent,
  onReload,
  tried,
}: {
  /** The stored rule for a change; none for a new rule. */
  rule?: AbuseRule;
  draft: RuleDraft;
  onDraft: (next: RuleDraft) => void;
  onSent: (request: SentRequest) => void;
  onReload?: () => void;
  /** P-1021 (X8 (k)): the dry run's refusal of this draft, said under the field it names. */
  tried?: ApiProblem;
}) {
  const actions = useRuleActions();
  const isNew = rule === undefined;
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const [stale, setStale] = useState(false);
  const [duplicate, setDuplicate] = useState(false);
  const [server, setServer] = useState<ApiProblem | undefined>();
  const problems = draftProblems(draft, isNew);
  const problemOf = (field: RuleField) => {
    if (field === 'key' && duplicate) return t('admin.rules.key_taken');
    const local = problems.find((problem) => problem.field === field);
    if (shown && local) return ruleProblemText(local);
    // The server's own refusal of a field, as its code says (never its English); the save's, or
    // else the dry run's (P-1021, X8 (k), whose pattern comes as `draft.pattern`). P-1206
    // (TRX-980): a refused pattern with its reason and position reads as the console's own check.
    const on = (error: { path: string }) =>
      error.path === field || (field === 'pattern' && isPatternPath(error.path));
    const remote = server?.errors.find(on) ?? tried?.errors.find(on);
    if (!remote) return undefined;
    const refused = serverPatternProblem(remote);
    if (refused) return ruleProblemText(refused);
    return serverFieldText(remote.code, t(FIELD_LABELS[field]));
  };
  const set = (next: Partial<RuleDraft>) => {
    setServer(undefined);
    if (next.key !== undefined) setDuplicate(false);
    onDraft({ ...draft, ...next });
  };
  const toggle = <T extends string>(list: readonly T[], value: T) =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value];

  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const save = async () => {
    setShown(true);
    setServer(undefined);
    if (problems.length > 0 || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    const outcome = isNew
      ? await actions.create(draft, reason)
      : await actions.change(rule, draft, reason);
    if (outcome.kind === 'sent') {
      setReason('');
      setShown(false);
      onSent(outcome.request);
    } else if (outcome.kind === 'stale') setStale(true);
    else if (outcome.kind === 'duplicate') setDuplicate(true);
    else if (outcome.kind === 'invalid') setServer(outcome.problem);
  };

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      data-testid="rule.form"
    >
      {stale ? (
        <div data-testid="rule.stale">
          <Notice live tone="warning" title={t('admin.rules.stale')}>
            <Button variant="secondary" size="compact" type="button" onClick={onReload}>
              {t('admin.rules.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      {isNew ? (
        <Field
          label={t('admin.rules.key')}
          required
          hint={t('admin.rules.key_hint')}
          error={problemOf('key')}
        >
          {(control) => (
            <TextInput
              {...control}
              value={draft.key}
              maxLength={80}
              pattern={KEY_PATTERN.source}
              className="font-mono"
              onChange={(event) => set({ key: event.target.value })}
              data-testid="rule.key"
            />
          )}
        </Field>
      ) : null}
      <Field label={t('admin.rules.name')} required error={problemOf('name')}>
        {(control) => (
          <TextInput
            {...control}
            value={draft.name}
            maxLength={NAME_MAX}
            onChange={(event) => set({ name: event.target.value })}
            data-testid="rule.name"
          />
        )}
      </Field>
      <Field label={t('admin.rules.column_kind')} required>
        {(control) => (
          <Select
            {...control}
            value={draft.kind}
            onChange={(event) => set({ kind: event.target.value as RuleDraft['kind'] })}
            data-testid="rule.kind"
          >
            {RULE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {ruleKindLabel(kind)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {hasPattern(draft.kind) ? (
        <Field
          label={t('admin.rules.pattern')}
          required
          hint={t(
            draft.kind === 'keyword'
              ? 'admin.rules.pattern_hint_keyword'
              : 'admin.rules.pattern_hint_regex',
          )}
          error={problemOf('pattern')}
        >
          {(control) => (
            <TextArea
              {...control}
              rows={3}
              value={draft.pattern}
              className="font-mono"
              spellCheck={false}
              onChange={(event) => set({ pattern: event.target.value })}
              data-testid="rule.pattern"
            />
          )}
        </Field>
      ) : null}
      {draft.kind === 'velocity' ? (
        <div className="flex flex-wrap gap-4">
          <Field
            label={t('admin.rules.window_seconds')}
            required
            error={problemOf('window_seconds')}
          >
            {(control) => (
              <TextInput
                {...control}
                inputMode="numeric"
                value={draft.window_seconds}
                frameClassName="w-36"
                onChange={(event) => set({ window_seconds: event.target.value })}
                data-testid="rule.window_seconds"
              />
            )}
          </Field>
          <Field label={t('admin.rules.count')} required error={problemOf('count')}>
            {(control) => (
              <TextInput
                {...control}
                inputMode="numeric"
                value={draft.count}
                frameClassName="w-28"
                onChange={(event) => set({ count: event.target.value })}
                data-testid="rule.count"
              />
            )}
          </Field>
        </div>
      ) : null}
      {draft.kind === 'classifier' ? (
        <Field
          label={t('admin.rules.min_score')}
          required
          hint={t('admin.rules.min_score_hint')}
          error={problemOf('min_score')}
        >
          {(control) => (
            <TextInput
              {...control}
              inputMode="decimal"
              value={draft.min_score}
              frameClassName="w-28"
              onChange={(event) => set({ min_score: event.target.value })}
              data-testid="rule.min_score"
            />
          )}
        </Field>
      ) : null}
      <Choices
        legend={t('admin.rules.surfaces')}
        hint={t('admin.rules.surfaces_hint')}
        error={problemOf('applies_to')}
        testId="rule.surfaces"
      >
        {ABUSE_RULE_SURFACES.map((surface) => (
          <Tick
            key={surface}
            label={surface}
            checked={draft.applies_to.includes(surface)}
            onChange={() => set({ applies_to: toggle<RuleSurface>(draft.applies_to, surface) })}
            testId={`rule.surface.${surface}`}
          />
        ))}
      </Choices>
      <Field label={t('admin.rules.column_action')} required error={problemOf('action')}>
        {(control) => (
          <Select
            {...control}
            value={draft.action}
            onChange={(event) => set({ action: event.target.value as RuleDraft['action'] })}
            data-testid="rule.action"
          >
            {RULE_ACTIONS.map((action) => (
              <option
                key={action}
                value={action}
                disabled={action === 'auto_restrict' && !canAutoRestrict(draft.kind)}
              >
                {ruleActionLabel(action)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Choices
        legend={t('admin.rules.locales')}
        hint={t('admin.rules.locales_hint')}
        error={problemOf('locales')}
        testId="rule.locales"
      >
        {APP_LOCALES.map((locale) => (
          <Tick
            key={locale}
            label={locale}
            checked={draft.locales.includes(locale)}
            onChange={() => set({ locales: toggle<RuleLocale>(draft.locales, locale) })}
            testId={`rule.locale.${locale}`}
          />
        ))}
      </Choices>
      <Tick
        label={t('admin.rules.active_label')}
        checked={draft.is_active}
        onChange={() => set({ is_active: !draft.is_active })}
        testId="rule.active"
      />
      <Field
        label={t('admin.rules.reason')}
        required
        hint={t('admin.rules.reason_hint')}
        error={shown && !reasonOk(reason) ? t('admin.rules.reason_invalid') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={2}
            maxLength={2000}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            data-testid="rule.reason"
          />
        )}
      </Field>
      {server && !server.errors.some((error) => error.path in FIELD_LABELS) ? (
        <p role="alert" className="text-body-sm text-error" data-testid="rule.refused">
          {problemMessage(server)}
        </p>
      ) : null}
      <div>
        <Button type="submit" disabled={actions.busy} data-testid="rule.send">
          {t('admin.rules.send_for_approval')}
        </Button>
      </div>
    </form>
  );
}

/** A stored rule's change waiting for a second admin: no other change until it is decided (Q2). */
export function RulePending({ approvalId }: { approvalId: string }) {
  return (
    <div data-testid="rule.pending">
      <Notice
        tone="warning"
        title={t('admin.rules.pending_title')}
        action={<ViewRequest id={approvalId} />}
      >
        {t('admin.rules.pending_body')}
      </Notice>
    </div>
  );
}

/**
 * The API names a refused draft field under `draft.` (`draft.pattern`); the form names it alone.
 * P-1205 found the dry run's refusal never reached the form because of it (P-1021's fake said
 * `pattern`).
 */
const asFormProblem = (problem: ApiProblem): ApiProblem => ({
  ...problem,
  errors: problem.errors.map((error) =>
    error.path.startsWith('draft.') ? { ...error, path: error.path.slice('draft.'.length) } : error,
  ),
});

export function RuleDryRun({
  rule,
  draft,
  onRefused,
}: {
  /** The stored rule; none for a new rule, which is tried as the form holds it (P-1205). */
  rule?: AbuseRule;
  draft: RuleDraft;
  /**
   * P-1021 (X8 (k)): hands a 422 on the draft's fields to the form above; true when the form
   * shows it, so this panel only points there.
   */
  onRefused?: (problem: ApiProblem) => boolean;
}) {
  const actions = useRuleActions();
  const [sample, setSample] = useState('');
  const [surface, setSurface] = useState<RuleSurface>(
    rule?.applies_to[0] ?? draft.applies_to[0] ?? 'message',
  );
  const [locale, setLocale] = useState<RuleLocale | ''>('');
  const [result, setResult] = useState<AbuseRuleTestResult | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [shown, setShown] = useState(false);
  const draftReady = draftProblems(draft, false).length === 0;
  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();

  const run = async () => {
    setShown(true);
    setResult(undefined);
    setError(undefined);
    if (!sampleOk(sample) || !draftReady) {
      focusInvalid();
      return;
    }
    const outcome = await actions.dryRun(rule, draft, sample, surface, locale);
    if (outcome.kind === 'result') setResult(outcome.result);
    else if (outcome.kind === 'limited') setError(t('admin.rules.test_limited'));
    else if (outcome.kind === 'invalid' && onRefused?.(asFormProblem(outcome.problem))) {
      setError(t('admin.rules.test_pattern_refused'));
    } else if (outcome.kind !== 'cancelled') setError(problemMessage(outcome.problem));
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      data-testid="rule.test"
    >
      <h2 className="text-heading-sm font-bold">{t('admin.rules.test_title')}</h2>
      <p className="text-body-sm text-fg-2">{t('admin.rules.test_description')}</p>
      <Field
        label={t('admin.rules.sample')}
        required
        hint={t('admin.rules.sample_hint')}
        error={shown && !sampleOk(sample) ? t('admin.rules.sample_invalid') : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={3}
            maxLength={SAMPLE_MAX}
            value={sample}
            autoComplete="off"
            onChange={(event) => setSample(event.target.value)}
            data-testid="rule.sample"
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-4">
        <Field label={t('admin.rules.sample_surface')}>
          {(control) => (
            <Select
              {...control}
              value={surface}
              frameClassName="w-44"
              onChange={(event) => setSurface(event.target.value as RuleSurface)}
              data-testid="rule.sample_surface"
            >
              {ABUSE_RULE_SURFACES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label={t('admin.rules.sample_locale')} requirement={t('admin.common.optional')}>
          {(control) => (
            <Select
              {...control}
              value={locale}
              frameClassName="w-28"
              onChange={(event) => setLocale(event.target.value as RuleLocale | '')}
              data-testid="rule.sample_locale"
            >
              <option value="">{t('admin.cases.any')}</option>
              {APP_LOCALES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      {shown && !draftReady ? (
        <p className="text-body-sm text-error" role="alert" data-testid="rule.test_draft_invalid">
          {t('admin.rules.test_draft_invalid')}
        </p>
      ) : null}
      <div>
        <Button
          type="button"
          variant="secondary"
          disabled={actions.busy}
          onClick={() => void run()}
          data-testid="rule.test_run"
        >
          {t('admin.rules.test_run')}
        </Button>
      </div>
      {error ? (
        <p className="text-body-sm text-error" role="alert" data-testid="rule.test_error">
          {error}
        </p>
      ) : null}
      {result ? (
        <dl
          className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body-sm"
          data-testid="rule.test_result"
        >
          <dt className="font-bold">{t('admin.rules.test_rule')}</dt>
          <dd data-testid="rule.test_rule">{testOutcomeLabel(result.rule)}</dd>
          <dt className="font-bold">{t('admin.rules.test_rule_set')}</dt>
          <dd data-testid="rule.test_rule_set">{testOutcomeLabel(result.rule_set)}</dd>
          <dt className="font-bold">{t('admin.rules.test_matched')}</dt>
          <dd className="font-mono" data-testid="rule.test_matched">
            {result.matched_rule_keys.length > 0
              ? result.matched_rule_keys.join(', ')
              : t('admin.rules.test_matched_none')}
          </dd>
        </dl>
      ) : null}
    </section>
  );
}

function Choices({
  legend,
  hint,
  error,
  testId,
  children,
}: {
  legend: string;
  hint: string;
  error?: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <fieldset className="flex flex-col gap-2" data-testid={testId}>
      <legend className="text-body-sm font-bold">{legend}</legend>
      <p className="text-caption text-fg-2">{hint}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-2">{children}</div>
      {error ? (
        <p className="text-body-sm text-error" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

function Tick({
  label,
  checked,
  onChange,
  testId,
}: {
  label: string;
  checked: boolean;
  onChange: () => void;
  testId: string;
}) {
  return (
    <label className="inline-flex items-center gap-2 text-body-sm">
      <input type="checkbox" checked={checked} onChange={onChange} data-testid={testId} />
      <span className="font-mono">{label}</span>
    </label>
  );
}
