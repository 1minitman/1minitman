import {
  LADDER_MAX_HOURS,
  LADDER_MAX_LOOKBACK_DAYS,
  LADDER_MAX_STEPS,
  SANCTION_CATEGORIES,
  sanctionsLadderProblems,
  type AdminSanctionReasonSchema,
  type AdminSanctionsLadderSchema,
  type LadderProblemCode,
  type LadderStep,
  type LadderStepAction,
  type SanctionCategory,
  type SanctionsLadder,
} from '@1minitman/contracts';
import { DEFAULT_LOCALE, translate, type MessageKey } from '@1minitman/i18n';
import type { z } from 'zod';
import { LIMITS } from './rbac';

// A16's sanctions ladder and reason codes (MOD-09-ADM-03 part b, P-0794; MOD-09 plan rules 26–27;
// coordinator, 22 Dec 2026). Both are changed only through an approval request: the ladder whole,
// with `If-Match` as the version it read; a reason code one at a time, with the row's `etag`. The
// ladder's rule 27 checks are the shared `sanctionsLadderProblems`, the same the API runs, so the
// form shows every problem before anything is sent. P-1204 (GAP-MOD09-93): both reads name the
// change already waiting for approval, if any, and the page sends no second one; the approval
// engine still refuses a change that another one overtook.

export { LADDER_MAX_HOURS, LADDER_MAX_LOOKBACK_DAYS, LADDER_MAX_STEPS, SANCTION_CATEGORIES };
export type { LadderStepAction, SanctionCategory, SanctionsLadder };
export type SanctionReason = z.infer<typeof AdminSanctionReasonSchema>;
/** The ladder as `GET /sanctions/ladder` serves it, with the change waiting, if any (P-1204). */
export type AdminSanctionsLadder = z.infer<typeof AdminSanctionsLadderSchema>;

export const SANCTIONS_TABS = ['ladder', 'reasons'] as const;
export type SanctionsTab = (typeof SANCTIONS_TABS)[number];
export interface SanctionsSearch {
  tab?: SanctionsTab;
}

/** The page's URL search: only the tab, and only a known one. */
export const sanctionsSearch = (raw: Record<string, unknown>): SanctionsSearch =>
  // The ladder is the default, so it is left out of the URL.
  SANCTIONS_TABS.includes(raw.tab as SanctionsTab) && raw.tab !== 'ladder'
    ? { tab: raw.tab as SanctionsTab }
    : {};

// ---- The ladder -------------------------------------------------------------------------------

/** One step as the form holds it: numbers as typed, a scope of none meaning all five. */
export interface StepDraft {
  action: LadderStepAction;
  /** Hours as typed; empty: open-ended. Restrict and suspend only. */
  duration: string;
  /** Restrict only; empty: every scope. */
  scope: string[];
}
export interface CategoryDraft {
  /** Days as typed; empty: all time. */
  lookback: string;
  steps: StepDraft[];
}
export type LadderDraft = Record<SanctionCategory, CategoryDraft>;

export const hasDuration = (action: LadderStepAction) =>
  action === 'restrict' || action === 'suspend';
export const hasScope = (action: LadderStepAction) => action === 'restrict';

export const draftFromLadder = (ladder: SanctionsLadder): LadderDraft =>
  Object.fromEntries(
    SANCTION_CATEGORIES.map((category) => {
      const stored = ladder.categories[category];
      return [
        category,
        {
          lookback: stored.lookback_days === null ? '' : String(stored.lookback_days),
          steps: stored.steps.map((step) => ({
            action: step.action,
            duration: step.duration_hours === undefined ? '' : String(step.duration_hours),
            scope: step.scope ? [...step.scope] : [],
          })),
        },
      ];
    }),
  ) as LadderDraft;

const WHOLE = /^[0-9]+$/;
const whole = (value: string, max: number): number | null => {
  const text = value.trim();
  if (!WHOLE.test(text)) return null;
  const number = Number(text);
  return number >= 1 && number <= max ? number : null;
};

/** The ladder the form would send. Durations and scopes go only where rule 27 allows them. */
export const ladderFromDraft = (draft: LadderDraft, version: number): SanctionsLadder => ({
  version,
  categories: Object.fromEntries(
    SANCTION_CATEGORIES.map((category) => {
      const { lookback, steps } = draft[category];
      return [
        category,
        {
          lookback_days:
            lookback.trim() === '' ? null : (whole(lookback, LADDER_MAX_LOOKBACK_DAYS) ?? 0),
          steps: steps.map((step): LadderStep => {
            const out: LadderStep = { action: step.action };
            if (hasDuration(step.action) && step.duration.trim() !== '') {
              out.duration_hours = whole(step.duration, LADDER_MAX_HOURS) ?? 0;
            }
            if (hasScope(step.action) && step.scope.length > 0) {
              out.scope = step.scope as NonNullable<LadderStep['scope']>;
            }
            return out;
          }),
        },
      ];
    }),
  ) as SanctionsLadder['categories'],
});

export type LadderFormCode = LadderProblemCode | 'duration_invalid' | 'lookback_invalid';
export interface LadderFormProblem {
  category: SanctionCategory;
  step?: number;
  code: LadderFormCode;
}

/** Everything that stops the form from being sent: the typed numbers, then rule 27's checks. */
export const ladderDraftProblems = (draft: LadderDraft): LadderFormProblem[] => {
  const problems: LadderFormProblem[] = [];
  for (const category of SANCTION_CATEGORIES) {
    const { lookback, steps } = draft[category];
    if (lookback.trim() !== '' && whole(lookback, LADDER_MAX_LOOKBACK_DAYS) === null) {
      problems.push({ category, code: 'lookback_invalid' });
    }
    steps.forEach((step, index) => {
      if (
        hasDuration(step.action) &&
        step.duration.trim() !== '' &&
        whole(step.duration, LADDER_MAX_HOURS) === null
      ) {
        problems.push({ category, step: index, code: 'duration_invalid' });
      }
    });
  }
  return [...problems, ...sanctionsLadderProblems(ladderFromDraft(draft, 1))];
};

/** The categories whose look-back or steps differ from the stored ladder. */
export const changedCategories = (draft: LadderDraft, ladder: SanctionsLadder) => {
  const stored = draftFromLadder(ladder);
  return SANCTION_CATEGORIES.filter(
    (category) => JSON.stringify(draft[category]) !== JSON.stringify(stored[category]),
  );
};

/** The ladder's `If-Match`: its version, quoted, as the API sends its ETag. */
export const ladderEtag = (ladder: Pick<SanctionsLadder, 'version'>) => `"${ladder.version}"`;

export const ladderBody = (draft: LadderDraft, ladder: SanctionsLadder, reason: string) => ({
  ladder: ladderFromDraft(draft, ladder.version),
  reason: reason.trim(),
});

/**
 * A server refusal's path (`ladder.categories.<category>.steps[.<n>]`, dots or brackets) as the
 * category and step it names; null if it names neither.
 */
export const ladderPathOf = (
  path: string,
): { category: SanctionCategory; step?: number } | null => {
  const parts = path.split(/[.[\]]+/).filter((part) => part !== '');
  const at = parts.indexOf('categories');
  const category = parts[at + 1] as SanctionCategory | undefined;
  if (at < 0 || !category || !SANCTION_CATEGORIES.includes(category)) return null;
  const step =
    parts[at + 2] === 'steps' && parts[at + 3] !== undefined ? Number(parts[at + 3]) : NaN;
  return Number.isInteger(step) ? { category, step } : { category };
};

// ---- Reason codes -----------------------------------------------------------------------------

export const CODE_PATTERN = /^[a-z_]{3,40}$/;
export const MESSAGE_KEY_PATTERN = /^[a-z][a-z0-9_.]{2,99}$/;
export const SORT_MAX = 32_767;

export interface ReasonDraft {
  code: string;
  category: SanctionCategory;
  label_key: string;
  /** Empty: no member message. */
  member_message_key: string;
  /** P-1484: empty, the app's general warning line. */
  member_warning_key: string;
  is_permanent: boolean;
  is_active: boolean;
  sort: string;
}

export type ReasonField =
  'code' | 'label_key' | 'member_message_key' | 'member_warning_key' | 'sort';
export type ReasonProblemCode =
  'code_invalid' | 'not_permanent_code' | 'key_invalid' | 'sort_invalid' | 'no_change';
export interface ReasonProblem {
  field: ReasonField | 'form';
  code: ReasonProblemCode;
}

export const emptyReasonDraft = (): ReasonDraft => ({
  code: '',
  category: 'other',
  label_key: '',
  member_message_key: '',
  member_warning_key: '',
  is_permanent: false,
  is_active: true,
  sort: '0',
});

export const draftFromReason = (reason: SanctionReason): ReasonDraft => ({
  code: reason.code,
  category: reason.category,
  label_key: reason.label_key,
  member_message_key: reason.member_message_key ?? '',
  member_warning_key: reason.member_warning_key ?? '',
  is_permanent: reason.is_permanent,
  is_active: reason.is_active,
  sort: String(reason.sort),
});

const sortOf = (draft: ReasonDraft): number | null => {
  const text = draft.sort.trim();
  if (!WHOLE.test(text)) return null;
  const number = Number(text);
  return number <= SORT_MAX ? number : null;
};

/** The fields a change would send: only those that differ from the stored row. */
const changedFields = (draft: ReasonDraft, stored: SanctionReason) => {
  const out: Record<string, unknown> = {};
  if (draft.category !== stored.category) out.category = draft.category;
  if (draft.label_key.trim() !== stored.label_key) out.label_key = draft.label_key.trim();
  const message = draft.member_message_key.trim() === '' ? null : draft.member_message_key.trim();
  if (message !== stored.member_message_key) out.member_message_key = message;
  const warning = draft.member_warning_key.trim() === '' ? null : draft.member_warning_key.trim();
  if (warning !== stored.member_warning_key) out.member_warning_key = warning;
  if (draft.is_active !== stored.is_active) out.is_active = draft.is_active;
  const sort = sortOf(draft);
  if (sort !== null && sort !== stored.sort) out.sort = sort;
  return out;
};

/** What stops a reason form from being sent (the API checks again, and the keys too). */
export const reasonDraftProblems = (
  draft: ReasonDraft,
  stored?: SanctionReason,
): ReasonProblem[] => {
  const problems: ReasonProblem[] = [];
  if (!stored) {
    if (!CODE_PATTERN.test(draft.code)) problems.push({ field: 'code', code: 'code_invalid' });
    else if (draft.is_permanent && !draft.code.startsWith('permanent')) {
      problems.push({ field: 'code', code: 'not_permanent_code' });
    }
  }
  if (!MESSAGE_KEY_PATTERN.test(draft.label_key.trim())) {
    problems.push({ field: 'label_key', code: 'key_invalid' });
  }
  const message = draft.member_message_key.trim();
  if (message !== '' && !MESSAGE_KEY_PATTERN.test(message)) {
    problems.push({ field: 'member_message_key', code: 'key_invalid' });
  }
  const warning = draft.member_warning_key.trim();
  if (warning !== '' && !MESSAGE_KEY_PATTERN.test(warning)) {
    problems.push({ field: 'member_warning_key', code: 'key_invalid' });
  }
  if (sortOf(draft) === null) problems.push({ field: 'sort', code: 'sort_invalid' });
  if (stored && problems.length === 0 && Object.keys(changedFields(draft, stored)).length === 0) {
    problems.push({ field: 'form', code: 'no_change' });
  }
  return problems;
};

export const reasonCreateBody = (draft: ReasonDraft, reason: string) => {
  const message = draft.member_message_key.trim();
  const warning = draft.member_warning_key.trim();
  return {
    code: draft.code,
    category: draft.category,
    label_key: draft.label_key.trim(),
    ...(message === '' ? {} : { member_message_key: message }),
    ...(warning === '' ? {} : { member_warning_key: warning }),
    is_permanent: draft.is_permanent,
    sort: sortOf(draft) ?? 0,
    reason: reason.trim(),
  };
};

export const reasonPatchBody = (draft: ReasonDraft, stored: SanctionReason, reason: string) => ({
  ...changedFields(draft, stored),
  reason: reason.trim(),
});

/** A reason's `If-Match`: its `etag` (a hash of the row), quoted. */
export const reasonEtag = (reason: Pick<SanctionReason, 'etag'>) => `"${reason.etag}"`;

/**
 * A copy key of the console's bundled English catalogue. The API also takes a published
 * translation string, so a key not found here is a warning, not a refusal (coordinator, Q2).
 */
export const isBundledKey = (key: string) =>
  translate(DEFAULT_LOCALE, key as MessageKey) !== undefined;

/** A key's English words, or null when the bundled catalogue has no such key. */
export const keyText = (key: string): string | null =>
  isBundledKey(key) ? translate(DEFAULT_LOCALE, key as MessageKey) : null;

/**
 * Q3: retiring this reason leaves its category with no active reason (the form asks to confirm,
 * naming the category). `reasons` is the whole list as read.
 */
export const retiresLastInCategory = (
  draft: ReasonDraft,
  stored: SanctionReason,
  reasons: readonly SanctionReason[],
) =>
  stored.is_active &&
  !draft.is_active &&
  !reasons.some(
    (other) => other.code !== stored.code && other.is_active && other.category === stored.category,
  );

export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};
