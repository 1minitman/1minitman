import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { MethodKind, SignInMethodsStore } from '../application/sign-in-methods';

// The rows of a member's sign-in methods (MOD-03-API-06b; GAP-MOD03-67) [SQL]:
// `password_credentials`, live `oauth_identities`, and the current `phone_numbers` row when it
// may sign in. Every statement names the member.

type Row = {
  method: MethodKind;
  added_at: Date | string;
  last_used_at: Date | string | null;
  email: string | null;
  e164: string | null;
};

const date = (value: Date | string) => (value instanceof Date ? value : new Date(value));

export const createSignInMethodsStore = (): SignInMethodsStore => ({
  async lockMember(tx: Tx, memberId) {
    await tx.execute(sql`SELECT 1 FROM users WHERE id = ${memberId}::uuid FOR UPDATE`);
  },

  async methods(tx: Tx, memberId) {
    const rows = await tx.execute<Row>(sql`
      SELECT 'password' AS method, set_at AS added_at, NULL::timestamptz AS last_used_at,
             NULL::text AS email, NULL::text AS e164
        FROM password_credentials WHERE user_id = ${memberId}::uuid
      UNION ALL
      SELECT provider::text, linked_at, last_used_at, provider_email::text, NULL
        FROM oauth_identities WHERE user_id = ${memberId}::uuid AND unlinked_at IS NULL
      UNION ALL
      SELECT 'phone', verified_at, NULL, NULL, e164::text
        FROM phone_numbers
       WHERE user_id = ${memberId}::uuid AND released_at IS NULL AND sign_in_enabled
         AND verified_at IS NOT NULL AND sim_swap_detected_at IS NULL`);
    return rows.map((row) => ({
      method: row.method,
      addedAt: date(row.added_at),
      lastUsedAt: row.last_used_at === null ? null : date(row.last_used_at),
      email: row.email,
      e164: row.e164,
    }));
  },

  async addPassword(tx: Tx, memberId, passwordHash) {
    const added = await tx.execute(sql`
      INSERT INTO password_credentials (user_id, password_hash)
      VALUES (${memberId}::uuid, ${passwordHash})
      ON CONFLICT (user_id) DO NOTHING
      RETURNING user_id`);
    return added.length > 0;
  },

  async removePassword(tx: Tx, memberId) {
    const removed = await tx.execute(sql`
      DELETE FROM password_credentials WHERE user_id = ${memberId}::uuid RETURNING user_id`);
    return removed.length > 0;
  },

  async unlinkProvider(tx: Tx, memberId, provider) {
    const removed = await tx.execute(sql`
      UPDATE oauth_identities SET unlinked_at = now()
       WHERE user_id = ${memberId}::uuid AND provider = ${provider}::oauth_provider_t
         AND unlinked_at IS NULL
      RETURNING id`);
    return removed.length > 0;
  },

  async disablePhone(tx: Tx, memberId) {
    const removed = await tx.execute(sql`
      UPDATE phone_numbers SET sign_in_enabled = false
       WHERE user_id = ${memberId}::uuid AND released_at IS NULL AND sign_in_enabled
      RETURNING id`);
    return removed.length > 0;
  },
});
