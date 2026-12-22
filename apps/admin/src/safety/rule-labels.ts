import type { FieldCode, RulePatternRefusal } from '@1minitman/contracts';
import type { AbuseRuleTestResult, RuleAction, RuleKind, RuleProblem } from '../lib/abuse-rules';
import { t, type MessageKey } from '../lib/i18n';

// A17's words for rule kinds, actions, test outcomes, rule 29's refusals and the form's problems
// (MOD-09-ADM-04, P-0792). Surfaces and locales show their codes, as the API names them.

export const ruleKindLabel = (kind: RuleKind) => t(`admin.rules.kind_${kind}` as MessageKey);

export const ruleActionLabel = (action: RuleAction) =>
  t(`admin.rules.action_${action}` as MessageKey);

export const testOutcomeLabel = (outcome: AbuseRuleTestResult['rule']) =>
  t(`admin.rules.outcome_${outcome}` as MessageKey);

export const refusalLabel = (reason: RulePatternRefusal) =>
  t(`admin.rules.refused_${reason}` as MessageKey);

/** One problem of the form as the field shows it. */
export const ruleProblemText = (problem: RuleProblem): string => {
  if (problem.kind === 'refused') {
    return t('admin.rules.pattern_refused', {
      reason: refusalLabel(problem.reason),
      position: problem.position + 1,
    });
  }
  return t(`admin.rules.problem_${problem.kind}` as MessageKey);
};

/**
 * A field the server refused, by its code only (STD-13: never the API's English), with the
 * field's own name; a refused pattern lands here only if the shared check changed between the
 * console and the server (GAP-MOD09-91).
 */
export const serverFieldText = (code: FieldCode | undefined, label: string) =>
  code
    ? t(`error.field.${code}` as MessageKey, { label, min: '', max: '' })
    : t('admin.rules.problem_server');
