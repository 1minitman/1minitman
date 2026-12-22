import type { FieldCode } from '@1minitman/contracts';
import { t, type MessageKey } from '../lib/i18n';
import type {
  LadderFormProblem,
  LadderStepAction,
  ReasonProblem,
  SanctionCategory,
} from '../lib/sanctions';

// A16's words for sanction categories, ladder steps and the forms' problems (MOD-09-ADM-03 part b,
// P-0794). Step actions and restriction scopes use the case decision's words (A14).

export const categoryLabel = (category: SanctionCategory) =>
  t(`admin.sanctions.category_${category}` as MessageKey);

export const stepActionLabel = (action: LadderStepAction) =>
  t(`admin.case_decide.decision_${action}` as MessageKey);

export const scopeLabel = (scope: string) => t(`admin.case_decide.scope_${scope}` as MessageKey);

export const ladderProblemText = (problem: LadderFormProblem) =>
  t(`admin.sanctions.problem_${problem.code}` as MessageKey);

export const reasonProblemText = (problem: ReasonProblem) =>
  t(`admin.sanctions.problem_${problem.code}` as MessageKey);

/** A field the server refused, by its code only (STD-13: never the API's English). */
export const serverFieldText = (code: FieldCode | undefined, label: string) =>
  code
    ? t(`error.field.${code}` as MessageKey, { label, min: '', max: '' })
    : t('admin.sanctions.problem_server');
