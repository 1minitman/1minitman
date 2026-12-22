import { CASE_KINDS, RESTRICTION_SCOPES } from '@1minitman/contracts';
import {
  MAX_DURATION_HOURS,
  NOTE_MAX,
  reasonsFor,
  TIMED_DECISIONS,
  type CaseDecision,
  type CaseReason,
  type RestrictionScope,
  type SafetyMacro,
} from './case-decide';
import type { CaseKind } from './case-queue';
import { LIMITS } from './rbac';

// The safety macros page (MOD-09-ADM, P-0790; MOD-09-API-09c; admin spec A14/A17 macros): a
// macro names a decision, a reason code that allows it (P-0807's list, open to macros.manage by
// P-0819), the case kinds it is offered on, an optional member message, a length and scope where
// they apply, and a note template (`{nickname}`, `{public_ref}`). Every write carries the
// admin's reason. A change sends only what changed, with `If-Match` from the macro's
// `updated_at` as the API gives it (the safety catalogue's ETag is that string itself, unlike
// A27's support macros).

export const MACRO_NAME_MIN = 2;
export const MACRO_NAME_MAX = 80;
/** `MemberMessageKeySchema`: lower-case words with dots and underscores, 3 to 100 long. */
const MESSAGE_KEY = /^[a-z][a-z0-9_.]{2,99}$/;

/** The page's URL: the state filter and the macro open in the editor (`new` for a new one). */
export interface SafetyMacroSearch {
  active?: boolean;
  edit?: string;
}

export const safetyMacroSearch = (raw: Record<string, unknown>): SafetyMacroSearch => {
  const search: SafetyMacroSearch = {};
  if (raw.active === true || raw.active === 'true') search.active = true;
  if (raw.active === false || raw.active === 'false') search.active = false;
  if (typeof raw.edit === 'string' && raw.edit.length > 0 && raw.edit.length <= 64) {
    search.edit = raw.edit;
  }
  return search;
};

export interface SafetyMacroForm {
  name: string;
  caseKinds: CaseKind[];
  decision: CaseDecision | '';
  reasonCode: string;
  memberMessageKey: string;
  durationHours: string;
  scope: RestrictionScope[];
  noteTemplate: string;
  active: boolean;
  reason: string;
}

export const emptySafetyMacroForm = (): SafetyMacroForm => ({
  name: '',
  caseKinds: [],
  decision: '',
  reasonCode: '',
  memberMessageKey: '',
  durationHours: '',
  scope: [],
  noteTemplate: '',
  active: true,
  reason: '',
});

export const safetyMacroForm = (macro: SafetyMacro): SafetyMacroForm => ({
  name: macro.name,
  caseKinds: CASE_KINDS.filter((kind) => macro.case_kinds.includes(kind)),
  decision: (macro.decision ?? '') as CaseDecision | '',
  reasonCode: macro.reason_code ?? '',
  memberMessageKey: macro.member_message_key ?? '',
  durationHours: macro.duration_hours === null ? '' : String(macro.duration_hours),
  scope: RESTRICTION_SCOPES.filter((scope) => macro.restriction_scope?.includes(scope)),
  noteTemplate: macro.note_template ?? '',
  active: macro.is_active,
  reason: '',
});

export type SafetyMacroField =
  'name' | 'decision' | 'reason_code' | 'member_message_key' | 'duration' | 'note' | 'reason';

/** What is wrong with the form, in field order; empty when it may be sent. */
export const safetyMacroErrors = (
  form: SafetyMacroForm,
  reasons: readonly CaseReason[],
): SafetyMacroField[] => {
  const errors: SafetyMacroField[] = [];
  const name = form.name.trim().length;
  if (name < MACRO_NAME_MIN || name > MACRO_NAME_MAX) errors.push('name');
  if (form.decision === '') errors.push('decision');
  else if (!reasonsFor(reasons, form.decision).some((r) => r.code === form.reasonCode)) {
    errors.push('reason_code');
  }
  const key = form.memberMessageKey.trim();
  if (key !== '' && !MESSAGE_KEY.test(key)) errors.push('member_message_key');
  if (form.decision !== '' && TIMED_DECISIONS.has(form.decision)) {
    const hours = form.durationHours.trim();
    if (
      hours !== '' &&
      (!/^[0-9]{1,5}$/.test(hours) || Number(hours) < 1 || Number(hours) > MAX_DURATION_HOURS)
    ) {
      errors.push('duration');
    }
  }
  if (form.noteTemplate.length > NOTE_MAX) errors.push('note');
  const reason = form.reason.trim().length;
  if (reason < LIMITS.reason.min || reason > LIMITS.reason.max) errors.push('reason');
  return errors;
};

/** The fields as the API stores them: length and scope only where the decision takes them. */
const stored = (form: SafetyMacroForm) => {
  const decision = form.decision as CaseDecision;
  const hours = form.durationHours.trim();
  return {
    name: form.name.trim(),
    case_kinds: CASE_KINDS.filter((kind) => form.caseKinds.includes(kind)),
    decision,
    reason_code: form.reasonCode,
    member_message_key: form.memberMessageKey.trim() === '' ? null : form.memberMessageKey.trim(),
    duration_hours: TIMED_DECISIONS.has(decision) && hours !== '' ? Number(hours) : null,
    restriction_scope:
      decision === 'restrict' && form.scope.length > 0
        ? RESTRICTION_SCOPES.filter((scope) => form.scope.includes(scope))
        : null,
    note_template: form.noteTemplate.trim() === '' ? null : form.noteTemplate,
    is_active: form.active,
  };
};

/** `POST /macros`: the nullable fields left out when empty. */
export const safetyMacroCreate = (form: SafetyMacroForm) => {
  const fields = stored(form);
  return {
    name: fields.name,
    case_kinds: fields.case_kinds,
    decision: fields.decision,
    reason_code: fields.reason_code,
    ...(fields.member_message_key ? { member_message_key: fields.member_message_key } : {}),
    ...(fields.duration_hours !== null ? { duration_hours: fields.duration_hours } : {}),
    ...(fields.restriction_scope ? { restriction_scope: fields.restriction_scope } : {}),
    ...(fields.note_template !== null ? { note_template: fields.note_template } : {}),
    is_active: fields.is_active,
    reason: form.reason.trim(),
  };
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `PATCH /macros/{id}`: only what changed (a cleared field is null), or null when nothing did. */
export const safetyMacroPatch = (macro: SafetyMacro, form: SafetyMacroForm) => {
  const next = stored(form);
  const before = {
    name: macro.name,
    case_kinds: CASE_KINDS.filter((kind) => macro.case_kinds.includes(kind)),
    decision: macro.decision,
    reason_code: macro.reason_code,
    member_message_key: macro.member_message_key,
    duration_hours: macro.duration_hours,
    restriction_scope: macro.restriction_scope
      ? RESTRICTION_SCOPES.filter((scope) => macro.restriction_scope?.includes(scope))
      : null,
    note_template: macro.note_template,
    is_active: macro.is_active,
  };
  const changed: Record<string, unknown> = {};
  for (const key of Object.keys(next) as (keyof typeof next)[]) {
    if (!same(next[key], before[key])) changed[key] = next[key];
  }
  if (Object.keys(changed).length === 0) return null;
  return { ...changed, reason: form.reason.trim() };
};

/** `If-Match` for a macro: its `updated_at` exactly as the API gave it, quoted. */
export const safetyMacroEtag = (macro: Pick<SafetyMacro, 'updated_at'>) => `"${macro.updated_at}"`;
