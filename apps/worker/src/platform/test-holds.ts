import postgres from 'postgres';
import { migrationUrl } from './test-database';

/**
 * Tests only (P-1058, TRX-834): a live legal hold on any subject, placed by a synthetic admin, as
 * the retention jobs see one (`has_legal_hold()`). Written through the migration login, as the
 * worker may not write holds; `cleanup()` removes the holds and the admin.
 */
export const holdFixture = () => {
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  let admin: string | null = null;
  const adminId = async () => {
    if (admin) return admin;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`hold-${crypto.randomUUID()}@example.com`}, 'Test Admin', 'hold', 'active',
              'not-a-real-hash')
      RETURNING id::text AS id`;
    admin = row!.id;
    return admin;
  };
  return {
    /** A live hold on the subject; returns its id. */
    async hold(kind: string, id: string): Promise<string> {
      const by = await adminId();
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES (${kind}, ${id}::uuid, 'Synthetic hold', ${by}::uuid, now() + interval '30 days',
                'pending_approval')
        RETURNING id::text AS id`;
      return row!.id;
    },
    async cleanup(): Promise<void> {
      if (admin) {
        await owner`DELETE FROM legal_holds WHERE requested_by = ${admin}::uuid`;
        await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
      }
      await owner.end();
    },
  };
};
