import type postgres from 'postgres';
import { jobFailedKey } from './failure-notifier';

// Test support (P-1086): an active admin holding exactly the given permissions through a synthetic
// role of their own, so a test can count the notifications that admin got however many other
// admins the shared database holds. Never imported by `main.ts`.

const letters = (text: string) =>
  text.replace(/[0-9-]/g, (c) => (c === '-' ? '' : 'ghijklmnop'[Number(c)]!));

export interface TestAdmin {
  id: string;
  /** Rows of `admin_notifications` this admin holds with the dedupe key. */
  notices(
    dedupeKey: string,
  ): Promise<{ type: string; priority: number; title: string; link: string | null }[]>;
  /** How many `job.failed` rows this admin holds for the job and id. */
  jobFailed(job: string, id: string): Promise<number>;
  remove(): Promise<void>;
}

export const testAdminHolding = async (
  sql: postgres.Sql,
  permissions: readonly string[],
): Promise<TestAdmin> => {
  const tag = letters(crypto.randomUUID()).slice(0, 16);
  const [admin] = await sql<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
    VALUES (${`p1086-${tag}@example.com`}, 'Synthetic Admin', 'Tester', 'active', 'not-a-real-hash')
    RETURNING id::text AS id`;
  const [role] = await sql<{ id: string }[]>`
    INSERT INTO admin_roles (key, name, description)
    VALUES (${`t_p_${tag}`}, ${`P-1086 ${tag}`}, 'P-1086 synthetic role for the alert tests')
    RETURNING id::text AS id`;
  for (const permission of permissions) {
    await sql`INSERT INTO admin_role_permissions (role_id, permission_key)
              VALUES (${role!.id}, ${permission})`;
  }
  await sql`INSERT INTO admin_user_roles (admin_id, role_id) VALUES (${admin!.id}, ${role!.id})`;
  const id = admin!.id;
  return {
    id,
    notices: async (dedupeKey) =>
      (
        await sql<{ type: string; priority: number; title: string; link: string | null }[]>`
          SELECT type, priority, title, link FROM admin_notifications
           WHERE admin_id = ${id} AND dedupe_key = ${dedupeKey}`
      ).map((row) => ({ ...row })),
    jobFailed: async (job, itemId) => {
      const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM admin_notifications
         WHERE admin_id = ${id} AND type = 'job.failed' AND dedupe_key = ${jobFailedKey(job, itemId)}`;
      return row!.n;
    },
    remove: async () => {
      await sql`DELETE FROM admin_notifications WHERE admin_id = ${id}`;
      await sql`DELETE FROM admin_user_roles WHERE admin_id = ${id}`;
      await sql`DELETE FROM admin_role_permissions WHERE role_id = ${role!.id}`;
      await sql`DELETE FROM admin_roles WHERE id = ${role!.id}`;
      await sql`DELETE FROM admin_users WHERE id = ${id}`;
    },
  };
};
