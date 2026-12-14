import type { REPORT_CONTEXTS, REPORT_SUBJECTS } from '@1minitman/contracts';

export type ReportContext = (typeof REPORT_CONTEXTS)[number];
export type ReportSubject = (typeof REPORT_SUBJECTS)[number];

/**
 * Reports (MOD-09-API-04, P-0486; MOD-09 §4.3 rules 1–8; TRX-278). Pure rules: which reports
 * freeze messages, which reasons count as money reports, and the due time.
 */

/** Rule 3: the contexts that are a chat, where `include_messages` freezes the pair's messages. */
export const CHAT_CONTEXTS: readonly ReportContext[] = ['chat_actions', 'dm_thread'];

/** Subjects that are a chat item; they freeze their own conversation (0100). */
export const CHAT_SUBJECTS: readonly ReportSubject[] = ['message', 'dm_request'];

/** Rule 8: the `report_reasons` keys of the money category (the seeded `money` reason). */
export const MONEY_REASONS: readonly string[] = ['money'];

/**
 * Subjects whose module is not built yet (groups MOD-12, meet-ups MOD-13): none can be resolved,
 * so a report of one answers 404 like any subject the caller cannot see (GAP-MOD09-35).
 */
export const UNRESOLVED_SUBJECTS: readonly ReportSubject[] = ['group', 'group_message', 'meetup'];

/** True when the report asks for the pair's messages (rule 3). */
export const asksForMessages = (input: {
  include_messages: boolean;
  context: ReportContext;
  subject_type: ReportSubject;
}): boolean =>
  input.include_messages &&
  (CHAT_CONTEXTS.includes(input.context) || CHAT_SUBJECTS.includes(input.subject_type));

/** Rule 2: due `sla_minutes` after filing. */
export const slaDueAt = (now: Date, slaMinutes: number): Date =>
  new Date(now.getTime() + slaMinutes * 60_000);

export const isMoneyReason = (reasonKey: string): boolean => MONEY_REASONS.includes(reasonKey);
