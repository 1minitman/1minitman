import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import type { AbuseRuleEvaluator } from '../../member-identity';
import {
  blockedNoteCode,
  effectivePresence,
  INVISIBLE_ENTITLEMENT,
  INVISIBLE_UPSELL,
  type MemberStatus,
  type MemberStatusView,
  type Presence,
} from '../domain/status';

// `PUT /v1/me/status` (MOD-07-API-07, P-0433; rule 24, rule 26; TRX-236).

export interface StatusStore {
  /** The member's language for the abuse rules (`users.locale`). */
  locale(memberId: string): Promise<string>;
  /** Saves both fields in one member transaction and returns what is stored. */
  save(
    memberId: string,
    presence: Presence,
    note: string | null,
  ): Promise<{ presence: Presence; note: string | null }>;
}

export interface MemberStatusDeps {
  store: StatusStore;
  entitlements: EntitlementResolver;
  abuse: AbuseRuleEvaluator;
}

export interface MemberStatusService {
  set(memberId: string, input: MemberStatus): Promise<MemberStatusView>;
}

const canBeInvisible = async (entitlements: EntitlementResolver, memberId: string) =>
  (await entitlements.resolve(memberId))?.entitlements[INVISIBLE_ENTITLEMENT] === true;

/**
 * The PUT replaces the status: a missing note and `null` both clear it (TRX-236). Invisible needs
 * `presence.invisible` (403 `entitlement`, upsell Gold). The note, already trimmed and at most 40
 * characters (the contract), passes the abuse rules for `status_note` [TR §13.4]: a `block_inline`
 * match is a 422 with `contact_details` or `not_allowed`. Saving the same values again changes
 * nothing, so the mobile outbox may replay it (rule 26).
 */
export const createMemberStatus = (deps: MemberStatusDeps): MemberStatusService => ({
  async set(memberId, input) {
    const allowed = await canBeInvisible(deps.entitlements, memberId);
    if (input.presence === 'invisible' && !allowed) {
      throw new ProblemError('entitlement', {
        entitlement: INVISIBLE_ENTITLEMENT,
        upsell: INVISIBLE_UPSELL,
      });
    }
    const note = input.note ?? null;
    if (note !== null) {
      const verdict = await deps.abuse.evaluate({
        surface: 'status_note',
        text: note,
        locale: await deps.store.locale(memberId),
        userId: memberId,
      });
      if (verdict.blocked) {
        const code = blockedNoteCode(
          verdict.matches.filter((m) => m.action === 'block_inline').map((m) => m.key),
        );
        throw new ProblemError('validation', {
          errors: [{ path: 'note', code, message: 'This note is not allowed' }],
        });
      }
    }
    const saved = await deps.store.save(memberId, input.presence, note);
    return { presence: effectivePresence(saved.presence, allowed), note: saved.note };
  },
});
