import { createHash } from 'node:crypto';
import { type SANCTION_CATEGORIES } from '@1minitman/contracts';
import { translate, type MessageKey } from '@1minitman/i18n';

// A17 sanction reason codes and A14 safety macros (MOD-09-API-09c, P-0501; TRX-290;
// GAP-MOD09-72..76). Reason codes back the ladder and the decision panel, so they change only by
// approval and are retired, never deleted; macros are audited edits of `macros.manage`.

/** GAP-MOD09-72: the approval verbs of reason codes (`<action>.request` when asked). */
export const REASON_CREATE = 'sanction_reason.create';
export const REASON_UPDATE = 'sanction_reason.update';
export const SANCTIONS_MANAGE = 'sanctions.manage';
export const MACROS_MANAGE = 'macros.manage';
export const MACRO_CREATE = 'macro.create';
export const MACRO_UPDATE = 'macro.update';
export const MACRO_DELETE = 'macro.delete';

export interface FieldProblem {
  path: string;
  code: 'not_allowed' | 'invalid_format';
  message: string;
}

/** A reason row as the list shows it. */
export type ReasonRow = {
  code: string;
  category: (typeof SANCTION_CATEGORIES)[number];
  label_key: string;
  member_message_key: string | null;
  is_permanent: boolean;
  is_active: boolean;
  sort: number;
  /** P-1483 (TRX-1258): the text a warning under this reason shows the member. */
  member_warning_key: string | null;
};

/**
 * GAP-MOD09-73: `decision_reasons` has no version column, so a reason's ETag is a hash of its
 * fields in this fixed order. Any change to a field changes the tag; the order never changes
 * (a reordered list would turn every stored tag stale at once).
 */
export const REASON_ETAG_FIELDS = [
  'code',
  'category',
  'label_key',
  'member_message_key',
  'is_permanent',
  'is_active',
  'sort',
  // P-1483 (TRX-1258): appended, so the fields before keep their places; every stored tag still
  // changes once, as the row gained a field (a pending change from before is refused as overtaken).
  'member_warning_key',
] as const satisfies readonly (keyof ReasonRow)[];

export const reasonEtag = (row: ReasonRow): string =>
  createHash('sha256')
    .update(JSON.stringify(REASON_ETAG_FIELDS.map((field) => row[field])))
    .digest('hex')
    .slice(0, 32);

/** The table CHECK, answered as a field problem: a permanent code starts with `permanent`. */
export const permanentProblem = (code: string, isPermanent: boolean): FieldProblem | null =>
  isPermanent && !code.startsWith('permanent')
    ? { path: 'code', code: 'not_allowed', message: 'A permanent code starts with "permanent"' }
    : null;

/** A copy key of the shipped English catalogue (admins never write the member's words). */
export const isBundledKey = (key: string): boolean =>
  translate('en', key as MessageKey) !== undefined;
