import type { Scope } from '../../admin-access';
import { caseVisible } from '../../safety-cases';

// A14 reports as rules without a database (MOD-09-API-07, P-0491; plan §4.3 rules 16–18;
// [ADM A14]; TRX-283): who sees a report, which states take which write, and how frozen evidence
// reads for an admin.

export const REPORTS_READ = 'reports.read';
export const REPORTS_ACTION = 'reports.action';
export const EVIDENCE_READ = 'conversations.read_reported';

/** The case kind of a report: its scope is the A14 `report` queue's (rule 15). */
export const REPORT_CASE_KIND = 'report';

/** The statuses a report can still be triaged, resolved or linked in. */
export const OPEN_REPORT_STATUSES = ['open', 'triaged', 'in_review'] as const;
export const isOpenReport = (status: string): boolean =>
  (OPEN_REPORT_STATUSES as readonly string[]).includes(status);

/**
 * The actions a case decision applies to a member or their content. "Actioned" means one of these
 * is on the report's case and has not been reversed (coordinator, 14 Dec 2026): a dismissal, an
 * escalation or an age-check request is not an action applied.
 */
export const APPLIED_ACTIONS = [
  'warn',
  'restrict',
  'suspend',
  'ban',
  'hide_content',
  'remove_content',
] as const;

/** What the scope rule reads of a report: its case's queue state and its country. */
export interface ReportScopeTarget {
  country: string | null;
  caseStatus: string | null;
  claimedBy: string | null;
}

/**
 * Rule 15 for reports: the report case's scope. A country admin sees that country's reports; a
 * `report` queue reviewer sees the queue's unclaimed cases and their own claims; anything else is
 * 404 to the caller.
 */
export const reportVisible = (
  scopes: readonly Scope[],
  target: ReportScopeTarget,
  adminId: string,
): boolean =>
  caseVisible(
    scopes,
    {
      kind: REPORT_CASE_KIND,
      status: target.caseStatus ?? 'queued',
      country: target.country,
      claimedBy: target.claimedBy,
    },
    adminId,
  );

/** Why a duplicate link is refused (each is 409 `illegal_state`). */
export type DuplicateRefusal =
  'self' | 'report_not_open' | 'primary_not_open' | 'report_has_duplicates';

/**
 * A duplicate link may not form a cycle or a chain: the report and its primary differ, both are
 * open (so the primary is not itself a duplicate or resolved), and no other report points at the
 * report being linked.
 */
export const duplicateRefusal = (input: {
  reportId: string;
  primaryId: string;
  reportStatus: string;
  primaryStatus: string;
  reportHasDuplicates: boolean;
}): DuplicateRefusal | null => {
  if (input.reportId === input.primaryId) return 'self';
  if (!isOpenReport(input.reportStatus)) return 'report_not_open';
  if (!isOpenReport(input.primaryStatus)) return 'primary_not_open';
  if (input.reportHasDuplicates) return 'report_has_duplicates';
  return null;
};

/** One frozen message as an admin reads it: the sender is a role, never a name or id (Risk 6). */
export interface EvidenceMessage {
  sender: 'reporter' | 'reported_member' | 'other';
  kind: string;
  text: string | null;
  sent_at: string;
  safety_flags: string[];
}

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const isoOf = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

/**
 * The messages of a `message_snapshot`, as MOD-09-API-04 freezes them (P-0486, migration 0100's
 * freeze_report_messages(); GAP-MOD09-51): a bare JSON array, oldest first, each element
 * `{id, from, kind, body, created_at}` with `from` `'reporter'`, `'reported'` or null (a system
 * message, or a sender whose account is gone) and `body` null for a message deleted for everyone.
 * Senders are shown as roles only (Risk 6); an element without a readable time is left out.
 * `group_message_snapshot` (0217, P-0738) has the same shape, other senders as `other_member`.
 */
export const snapshotMessages = (snapshot: unknown): EvidenceMessage[] => {
  if (!Array.isArray(snapshot)) return [];
  const out: EvidenceMessage[] = [];
  for (const entry of snapshot) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const sentAt = isoOf(item.created_at);
    if (!sentAt) continue;
    out.push({
      sender:
        item.from === 'reporter'
          ? 'reporter'
          : item.from === 'reported'
            ? 'reported_member'
            : 'other',
      kind: textOf(item.kind) ?? 'text',
      text: textOf(item.body),
      sent_at: sentAt,
      safety_flags: [],
    });
  }
  return out;
};

/**
 * Call metadata as MOD-09-API-04 writes it (P-0486): `{started_at, answered_at, ended_at,
 * duration_s}`; the console sees the start, the duration, and whether the call was answered and
 * ended (rule 3: no caller, callee or number). A call that rang unanswered, or has no end, is
 * `answered` or `ended` false with 0 seconds, never a 0-second call. No start reads as none.
 */
export const snapshotCall = (
  snapshot: unknown,
): { started_at: string; duration_seconds: number; answered: boolean; ended: boolean } | null => {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const item = snapshot as Record<string, unknown>;
  const startedAt = isoOf(item.started_at);
  if (!startedAt) return null;
  const answered = isoOf(item.answered_at) !== null;
  const ended = isoOf(item.ended_at) !== null;
  const duration = item.duration_s;
  if (duration === null || duration === undefined) {
    return { started_at: startedAt, duration_seconds: 0, answered, ended };
  }
  if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 0) return null;
  return { started_at: startedAt, duration_seconds: duration, answered, ended };
};

/**
 * P-1043 (TRX-819; survey P-1040): the profile fields a reviewer is shown from a frozen
 * `profile_snapshot`: what the member showed others, never contact or locating data. Text fields
 * are kept as text, `age` and `height_cm` as whole numbers. Never email, phone, the exact birth
 * date, coordinates, employer or any other key: a key not named here is dropped.
 */
const PROFILE_TEXT_FIELDS = [
  'nickname',
  'gender',
  'interested_in',
  'intention',
  'bio',
  'job_title',
  'city_name',
  'country',
  'status_note',
] as const;
const PROFILE_NUMBER_FIELDS = ['age', 'height_cm'] as const;
/** A prompt's words: its key or question, and the member's answer. */
const PROMPT_FIELDS = ['prompt_key', 'question', 'answer'] as const;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const promptsOf = (value: unknown): Record<string, string>[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: Record<string, string>[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const prompt: Record<string, string> = {};
    for (const field of PROMPT_FIELDS) {
      const text = (entry as Record<string, unknown>)[field];
      if (typeof text === 'string') prompt[field] = text;
    }
    if (Object.keys(prompt).length > 0) out.push(prompt);
  }
  return out;
};

/** Photos by media id only: a stored key or URL is never passed on. */
const photosOf = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    const id =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? (entry as Record<string, unknown>).media_id
          : undefined;
    if (typeof id === 'string' && UUID_TEXT.test(id)) out.push(id);
  }
  return out;
};

/** A profile snapshot as frozen, cut to the allow-list above; anything but an object reads as none. */
export const snapshotProfile = (snapshot: unknown): Record<string, unknown> | null => {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const item = snapshot as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of PROFILE_TEXT_FIELDS) {
    const value = item[field];
    if (typeof value === 'string' || value === null) out[field] = value;
  }
  for (const field of PROFILE_NUMBER_FIELDS) {
    const value = item[field];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) out[field] = value;
  }
  const prompts = promptsOf(item.prompts);
  if (prompts) out.prompts = prompts;
  const photos = photosOf(item.photos);
  if (photos) out.photos = photos;
  return out;
};

/** `evidence.viewer_idle_minutes`, a whole number of minutes from 1 to 120, else the seed 10. */
export const idleMinutes = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 120 ? value : 10;
