import {
  ABUSE_PATTERN_MAX,
  ABUSE_RULE_SURFACES,
  APP_LOCALES,
  RULE_ACTIONS,
  RULE_KINDS,
  RULE_PATTERN_REFUSALS,
  checkRulePattern,
  type AdminAbuseRuleHitsSchema,
  type AdminAbuseRuleSchema,
  type AdminAbuseRuleTestResultSchema,
  type RulePatternRefusal,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { LIMITS } from './rbac';

// A17's abuse rules (MOD-09-ADM-04, P-0792; MOD-09 plan §4.3, rules 28–31; coordinator, 22 Dec
// 2026). Every change is an approval request (rule 28), sent whole with `If-Match` as the rule's
// `version`. Rule 29: a regex is checked here with the API's own check (`checkRulePattern`, shared
// through the contracts) before anything is sent, so its refusal and position show under the
// field; the server's 422 says the same only in English (GAP-MOD09-91), so the console falls back
// to the field code's text. Rule 30: `auto_restrict` only for velocity and classifier rules. Rule
// 31: a dry run's sample is never stored, and no matched text is ever shown.

export type AbuseRule = z.infer<typeof AdminAbuseRuleSchema>;
export type AbuseRuleHits = z.infer<typeof AdminAbuseRuleHitsSchema>;
export type AbuseRuleTestResult = z.infer<typeof AdminAbuseRuleTestResultSchema>;
export type RuleKind = (typeof RULE_KINDS)[number];
export type RuleAction = (typeof RULE_ACTIONS)[number];
export type RuleSurface = (typeof ABUSE_RULE_SURFACES)[number];
export type RuleLocale = (typeof APP_LOCALES)[number];

/** The API's sorts besides the default (`key:asc`). */
export const RULE_SORTS = ['hits_7d:desc', 'updated_at:desc'] as const;
export type RuleSort = (typeof RULE_SORTS)[number];

export interface RuleSearch {
  kind?: RuleKind;
  action?: RuleAction;
  surface?: RuleSurface;
  locale?: RuleLocale;
  active?: boolean;
  sort?: RuleSort;
}

const oneOf = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  list.includes(value as T) ? (value as T) : undefined;

/** The URL keeps only what the API accepts; the default sort is left out. */
export const ruleSearch = (raw: Record<string, unknown>): RuleSearch => {
  const search: RuleSearch = {};
  const kind = oneOf(RULE_KINDS, raw.kind);
  if (kind) search.kind = kind;
  const action = oneOf(RULE_ACTIONS, raw.action);
  if (action) search.action = action;
  const surface = oneOf(ABUSE_RULE_SURFACES, raw.surface);
  if (surface) search.surface = surface;
  const locale = oneOf(APP_LOCALES, raw.locale);
  if (locale) search.locale = locale;
  if (raw.active === true || raw.active === 'true') search.active = true;
  if (raw.active === false || raw.active === 'false') search.active = false;
  const sort = oneOf(RULE_SORTS, raw.sort);
  if (sort) search.sort = sort;
  return search;
};

/** The API's query for a page: booleans as `true`/`false`, the cursor when paging. */
export const ruleQuery = (search: RuleSearch, cursor?: string) => {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined) query[key] = String(value);
  }
  if (cursor) query.cursor = cursor;
  return query;
};

export const isRuleFiltered = (search: RuleSearch) => Object.keys(search).length > 0;

/** `If-Match` for a change: the rule's `version`, quoted. */
export const ruleEtag = (rule: Pick<AbuseRule, 'version'>) => `"${rule.version}"`;

/** A rule's form, every field as typed. Numbers stay text until sent. */
export interface RuleDraft {
  key: string;
  name: string;
  kind: RuleKind;
  pattern: string;
  applies_to: RuleSurface[];
  action: RuleAction;
  window_seconds: string;
  count: string;
  min_score: string;
  locales: RuleLocale[];
  is_active: boolean;
}

export const emptyDraft = (): RuleDraft => ({
  key: '',
  name: '',
  kind: 'keyword',
  pattern: '',
  applies_to: [],
  action: 'flag',
  window_seconds: '',
  count: '',
  min_score: '',
  locales: [],
  is_active: true,
});

const numberText = (value: unknown) => (typeof value === 'number' ? String(value) : '');

export const draftFromRule = (rule: AbuseRule): RuleDraft => ({
  key: rule.key,
  name: rule.name,
  kind: rule.kind,
  pattern: rule.pattern ?? '',
  applies_to: [...rule.applies_to],
  action: rule.action,
  window_seconds: numberText(rule.threshold.window_seconds),
  count: numberText(rule.threshold.count),
  min_score: numberText(rule.threshold.min_score),
  locales: [...rule.locales],
  is_active: rule.is_active,
});

export const KEY_PATTERN = /^[a-z0-9_.]{3,80}$/;
export const NAME_MAX = 80;
export const SURFACES_MAX = 13;
export const LOCALES_MAX = 3;
const TEXT_KINDS: readonly RuleKind[] = ['keyword', 'regex'];
export const hasPattern = (kind: RuleKind) => TEXT_KINDS.includes(kind);
export const canAutoRestrict = (kind: RuleKind) => kind === 'velocity' || kind === 'classifier';

const wholePositive = (text: string) => {
  const value = Number(text.trim());
  return text.trim() !== '' && Number.isInteger(value) && value > 0 ? value : undefined;
};
const score = (text: string) => {
  const value = Number(text.trim());
  return text.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : undefined;
};

/** One field's problem, as the form shows it. */
export type RuleProblem =
  | { field: RuleField; kind: 'required' | 'key_format' | 'too_long' | 'whole_positive' }
  | { field: RuleField; kind: 'score' | 'surfaces' | 'locales' | 'auto_restrict' | 'keyword_terms' }
  | { field: 'pattern'; kind: 'refused'; reason: RulePatternRefusal; position: number };

export type RuleField =
  | 'key'
  | 'name'
  | 'pattern'
  | 'applies_to'
  | 'action'
  | 'window_seconds'
  | 'count'
  | 'min_score'
  | 'locales';

/**
 * Rule 29 as the API checks it: a keyword pattern needs a term (terms are split by `|`); a regex
 * passes the shared check, whose refusal names the construct and where it starts.
 */
export const patternProblem = (kind: RuleKind, pattern: string): RuleProblem | null => {
  if (!hasPattern(kind)) return null;
  if (pattern.length === 0) return { field: 'pattern', kind: 'required' };
  if (pattern.length > ABUSE_PATTERN_MAX) return { field: 'pattern', kind: 'too_long' };
  if (kind === 'keyword') {
    return pattern.split('|').some((term) => term.trim().length > 0)
      ? null
      : { field: 'pattern', kind: 'keyword_terms' };
  }
  const check = checkRulePattern(pattern);
  return check.ok
    ? null
    : { field: 'pattern', kind: 'refused', reason: check.reason, position: check.position };
};

/** The paths a pattern refusal comes on: a save's `pattern`, the dry run's `draft.pattern`. */
export const isPatternPath = (path: string) => path === 'pattern' || path === 'draft.pattern';

/**
 * P-1206 (TRX-980; GAP-MOD09-91, GAP-MOD09-99): the server's refusal of a regex pattern as the
 * console's own check words it, when its field error carries a known `reason` and a `position`;
 * null otherwise, so the field code's words are shown instead.
 */
export const serverPatternProblem = (error: {
  path: string;
  reason?: string;
  position?: number;
}): RuleProblem | null =>
  isPatternPath(error.path) &&
  error.position !== undefined &&
  (RULE_PATTERN_REFUSALS as readonly string[]).includes(error.reason ?? '')
    ? {
        field: 'pattern',
        kind: 'refused',
        reason: error.reason as RulePatternRefusal,
        position: error.position,
      }
    : null;

/** What the form still needs before it can be sent, in the form's order. */
export const draftProblems = (draft: RuleDraft, isNew: boolean): RuleProblem[] => {
  const problems: RuleProblem[] = [];
  if (isNew && !KEY_PATTERN.test(draft.key)) {
    problems.push({ field: 'key', kind: draft.key === '' ? 'required' : 'key_format' });
  }
  const name = draft.name.trim();
  if (name.length === 0) problems.push({ field: 'name', kind: 'required' });
  else if ([...name].length > NAME_MAX) problems.push({ field: 'name', kind: 'too_long' });
  const pattern = patternProblem(draft.kind, draft.pattern);
  if (pattern) problems.push(pattern);
  if (draft.applies_to.length === 0 || draft.applies_to.length > SURFACES_MAX) {
    problems.push({ field: 'applies_to', kind: 'surfaces' });
  }
  if (draft.action === 'auto_restrict' && !canAutoRestrict(draft.kind)) {
    problems.push({ field: 'action', kind: 'auto_restrict' });
  }
  if (draft.kind === 'velocity') {
    if (wholePositive(draft.window_seconds) === undefined) {
      problems.push({ field: 'window_seconds', kind: 'whole_positive' });
    }
    if (wholePositive(draft.count) === undefined) {
      problems.push({ field: 'count', kind: 'whole_positive' });
    }
  }
  if (draft.kind === 'classifier' && score(draft.min_score) === undefined) {
    problems.push({ field: 'min_score', kind: 'score' });
  }
  if (draft.locales.length > LOCALES_MAX) problems.push({ field: 'locales', kind: 'locales' });
  return problems;
};

/** Surfaces and locales in the contract's order, whatever order they were ticked in. */
const inOrder = <T extends string>(list: readonly T[], picked: readonly T[]) =>
  list.filter((value) => picked.includes(value));

const threshold = (draft: RuleDraft) =>
  draft.kind === 'velocity'
    ? { window_seconds: wholePositive(draft.window_seconds), count: wholePositive(draft.count) }
    : draft.kind === 'classifier'
      ? { min_score: score(draft.min_score) }
      : undefined;

/** The rule's fields as the API takes them: a pattern only for text kinds, a threshold only where one applies. */
const ruleFields = (draft: RuleDraft) => ({
  name: draft.name.trim(),
  kind: draft.kind,
  ...(hasPattern(draft.kind) ? { pattern: draft.pattern } : {}),
  applies_to: inOrder(ABUSE_RULE_SURFACES, draft.applies_to),
  action: draft.action,
  ...(threshold(draft) ? { threshold: threshold(draft) } : {}),
  locales: inOrder(APP_LOCALES, draft.locales),
  is_active: draft.is_active,
});

/** `POST /abuse-rules`: the key, the rule and the reason. */
export const createBody = (draft: RuleDraft, reason: string) => ({
  key: draft.key,
  ...ruleFields(draft),
  reason: reason.trim(),
});

/** `PATCH /abuse-rules/{id}`: the whole rule (the key never changes) and the reason. */
export const patchBody = (draft: RuleDraft, reason: string) => ({
  ...ruleFields(draft),
  reason: reason.trim(),
});

export const SAMPLE_MAX = 2000;

/** `POST /abuse-rules/{id}/test`: the sample, and the unsaved form as the draft. */
export const testBody = (
  draft: RuleDraft,
  sample: string,
  surface: RuleSurface,
  locale: RuleLocale | '',
) => ({
  sample,
  surface,
  ...(locale ? { locale } : {}),
  draft: {
    kind: draft.kind,
    ...(hasPattern(draft.kind) && draft.pattern ? { pattern: draft.pattern } : {}),
    action: draft.action,
    applies_to: inOrder(ABUSE_RULE_SURFACES, draft.applies_to),
    locales: inOrder(APP_LOCALES, draft.locales),
  },
});

export const sampleOk = (sample: string) => sample.length >= 1 && sample.length <= SAMPLE_MAX;

export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

/** A change cannot be asked for while another is waiting for approval (coordinator, Q2). */
export const isPending = (rule: Pick<AbuseRule, 'pending_approval_id'>) =>
  rule.pending_approval_id !== null;
