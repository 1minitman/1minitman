import type { MemberReveal, MemberRevealField } from '@1minitman/contracts';
import type { AuditContext } from '../../admin-access';

/*
 * The PII reveal (MOD-05-API-01; plan §4.1, §4.3 rules 2, 3 and 7, [ADM §1.3], [ADM A10]). The
 * route has already run the pipeline (permission `users.pii.read`, step-up per its flags); this
 * use case matches the member against the admin's scope, reads the named fields and writes the
 * `member.pii.reveal` row naming them, all in one transaction, and says until when they show.
 */

/** The audit action of a reveal (plan §4.1). */
export const MEMBER_PII_REVEAL_ACTION = 'member.pii.reveal';
/**
 * MOD-05-API-03b (TRX-218): a reveal refused because the member is out of scope, unknown or
 * erased, or the row named is not the member's, writes this in its own transaction once the
 * refusal is decided: the fields asked for and the cause, never a value. The answer stays the
 * same 404, so the cause cannot be probed.
 */
export const MEMBER_PII_REVEAL_DENIED_ACTION = 'member.pii.reveal.denied';

/** Why a reveal was refused, as the denied row records it. */
export type RevealDeniedCause = 'out_of_scope' | 'not_found';

/** The permission the reveal needs; `requires_reason` and `requires_reauth` in the seed. */
export const PII_READ_PERMISSION = 'users.pii.read';
/** How long a revealed field shows (GAP-MOD05-05, migration 0055). */
export const REVEAL_SECONDS_KEY = 'admin.pii_reveal_seconds';
/** The seeded value, used when the key is missing or out of its bounds. */
export const SEEDED_REVEAL_SECONDS = 300;

/** The row of `remote_config` the window comes from, as read. */
export interface RevealWindowRow {
  value: unknown;
  min: unknown;
  max: unknown;
}

/**
 * The reveal window in seconds: the key's whole number when it lies within its own bounds, else
 * the seeded 300. A reveal never fails for want of the setting: the window only tells the
 * console when to mask again, and the audit row is written either way.
 */
export const revealSeconds = (row: RevealWindowRow | null | undefined): number => {
  if (!row || (typeof row.value !== 'number' && typeof row.value !== 'string')) {
    return SEEDED_REVEAL_SECONDS;
  }
  const seconds = Number(row.value);
  if (!Number.isInteger(seconds) || seconds <= 0) return SEEDED_REVEAL_SECONDS;
  if (row.min !== null && row.min !== undefined && seconds < Number(row.min)) {
    return SEEDED_REVEAL_SECONDS;
  }
  if (row.max !== null && row.max !== undefined && seconds > Number(row.max)) {
    return SEEDED_REVEAL_SECONDS;
  }
  return seconds;
};

export interface RevealInput {
  /** The audit context of the request, with the reason (`auditContextFrom`). */
  context: Extract<AuditContext, { actorKind: 'admin' }>;
  memberId: string;
  fields: readonly MemberRevealField[];
}

export type RevealOutcome =
  | { ok: true; values: Partial<Record<MemberRevealField, string | null>>; seconds: number }
  /** Unknown, erased, or outside every scope the admin holds the permission in (rule 2). */
  | { ok: false; code: 'not_found' };

/** The port the use case needs: one audited transaction. */
export interface RevealStore {
  reveal(input: RevealInput): Promise<RevealOutcome>;
}

export interface MemberReveals {
  reveal(
    input: RevealInput,
  ): Promise<{ ok: true; value: MemberReveal } | { ok: false; code: 'not_found' }>;
}

export const createMemberReveals = ({
  store,
  now = () => new Date(),
}: {
  store: RevealStore;
  now?: () => Date;
}): MemberReveals => ({
  async reveal(input) {
    const outcome = await store.reveal(input);
    if (!outcome.ok) return outcome;
    const fields = Object.fromEntries(
      input.fields.map((field) => [field, outcome.values[field] ?? null]),
    );
    return {
      ok: true,
      value: {
        member_id: input.memberId,
        fields,
        reveal_until: new Date(now().getTime() + outcome.seconds * 1000).toISOString(),
      },
    };
  },
});
