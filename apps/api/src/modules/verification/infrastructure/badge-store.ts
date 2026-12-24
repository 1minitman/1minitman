import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { suggestVibes } from '../domain/vibes';
import type { PendingReplay } from './pending-replay';
import {
  ensureDraft,
  markStepDone,
  readApplicationView,
  type BadgeApplicationView,
  type BadgeContext,
} from './application-store';

// `GET /v1/badge`, `PUT /v1/me/vibes` and `GET /v1/me/vibes/suggestions` (MOD-06-API-02, P-0410,
// TRX-221; plan §4.1, B0 and B7; TRX-070, TRX-220), each in one member transaction.

export interface BadgeOverview {
  application: BadgeApplicationView | null;
  /**
   * The active USD list price of product `black_badge`: its Flutterwave (web) price, the USD
   * reference; null when unpriced (GAP-MOD06-12, P-0961; coordinator, 24 Dec 2026). The store
   * apps show the store SDK's localised price instead, once the store flow exists.
   */
  price: { amount_usd_cents: number; currency: 'USD' } | null;
  pending_action: {
    kind: string;
    gate: string;
    target_user_id: string | null;
    target_ref: string | null;
    created_at: string;
    expires_at: string;
  } | null;
}

/** The largest `smallint`, the type of `vibe_tags.id`. */
const SMALLINT_MAX = 32767;

const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const postgresBadgeStore = (database: Database, replay?: PendingReplay) => ({
  /**
   * B0: the open application (else the latest), the price block and the live pending action.
   * First replays a verified member's open Like or Somewhat (TRX-229), so a crash after the
   * approval is recovered here.
   */
  overview: async (memberId: string): Promise<BadgeOverview> => {
    await replay?.replay(memberId);
    return withMemberTx(database, memberId, async (tx) => {
      const application = await readApplicationView(tx, memberId, { latest: true });
      const [action] = await tx.execute<NonNullable<BadgeOverview['pending_action']>>(sql`
        SELECT kind, gate, target_user_id::text AS target_user_id, target_ref::text AS target_ref,
               ${iso('created_at')} AS created_at, ${iso('expires_at')} AS expires_at
          FROM pending_actions
         WHERE user_id = ${memberId}::uuid AND gate = 'black_badge'
           AND completed_at IS NULL AND expires_at > now()
         ORDER BY created_at DESC LIMIT 1`);
      // The current row per product and provider is the active one without an end (MOD-10's
      // `uq_prices_current`), as the plans list reads it.
      const [price] = await tx.execute<{ amount_usd_cents: number }>(sql`
        SELECT pr.amount_usd_cents::int AS amount_usd_cents
          FROM products p
          JOIN prices pr ON pr.product_id = p.id AND pr.is_active AND pr.valid_to IS NULL
         WHERE p.code = 'black_badge' AND p.is_active AND pr.provider = 'flutterwave'`);
      return {
        application,
        price: price ? { amount_usd_cents: Number(price.amount_usd_cents), currency: 'USD' } : null,
        pending_action: action ?? null,
      };
    });
  },

  /**
   * B7: 3–10 active tags replace the member's vibes, in the order given (`position`), as the
   * member's own (`source = 'user'`); step `vibe` done on the open application. With no open
   * application, `badge_context` starts the draft (TRX-220); without it the vibes are only saved.
   */
  putVibes: (
    memberId: string,
    input: { vibe_tag_ids: number[]; badge_context?: BadgeContext },
  ): Promise<{ vibe_tag_ids: number[]; application: BadgeApplicationView | null }> =>
    withMemberTx(database, memberId, async (tx) => {
      const ids = input.vibe_tag_ids;
      // `vibe_tags.id` is a smallint: a larger id cannot be a tag (and would not cast).
      const castable = ids.filter((id) => id <= SMALLINT_MAX);
      const active = await tx.execute<{ id: number }>(sql`
        SELECT id FROM vibe_tags
         WHERE id = ANY(${`{${castable.join(',')}}`}::smallint[]) AND is_active`);
      const known = new Set(active.map((row) => Number(row.id)));
      const missing = ids.filter((id) => !known.has(id));
      if (missing.length > 0) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'vibe_tag_ids',
              code: 'not_allowed',
              message: `Not an active tag: ${missing.join(', ')}`,
            },
          ],
        });
      }
      await ensureDraft(tx, memberId, input.badge_context);
      await tx.execute(sql`DELETE FROM profile_vibes WHERE user_id = ${memberId}::uuid`);
      await tx.execute(sql`
        INSERT INTO profile_vibes (user_id, vibe_tag_id, source, position)
        SELECT ${memberId}::uuid, id, 'user', n - 1
          FROM unnest(${`{${ids.join(',')}}`}::smallint[]) WITH ORDINALITY AS t(id, n)`);
      await markStepDone(tx, memberId, 'vibe');
      return { vibe_tag_ids: ids, application: await readApplicationView(tx, memberId) };
    }),

  /** TRX-070: the member's bio against the active tags' aliases; no vendor. */
  vibeSuggestions: (memberId: string): Promise<{ vibe_tag_ids: number[] }> =>
    withMemberTx(database, memberId, async (tx) => {
      const [profile] = await tx.execute<{ bio: string | null }>(sql`
        SELECT bio FROM profiles WHERE user_id = ${memberId}::uuid`);
      const tags = await tx.execute<{ id: number; slug: string; aliases: string[] }>(sql`
        SELECT id, slug, aliases FROM vibe_tags WHERE is_active
         ORDER BY popularity DESC, id`);
      return {
        vibe_tag_ids: suggestVibes(
          profile?.bio ?? '',
          tags.map((t) => ({ ...t, id: Number(t.id) })),
        ),
      };
    }),
});

export type BadgeStore = ReturnType<typeof postgresBadgeStore>;
