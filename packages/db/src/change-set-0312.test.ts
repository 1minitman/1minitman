import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0312_admin_export_link_and_scopes.sql (P-1043, TRX-819; P-1040 survey): the
// console export link's own life key, the newsletter export's step-up, and the case and report
// permissions held in no city scope, with the guard that stops the file while a live city grant
// of a role whose every permission loses city exists (ruling (ii)), and names each city grant of
// a role holding a case or report key in a NOTICE. The guard is run again from the file itself
// against city grants made in a transaction that is rolled back, so the shared database keeps
// nothing; the notices are captured on this file's own connection.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
/** P-1043 (TRX-819): every NOTICE this file's one connection receives, in order. */
const notices: string[] = [];
const owner = postgres(url ?? '', {
  max: 1,
  onnotice: (notice) => {
    notices.push(String(notice.message));
  },
});
const run = crypto.randomUUID().slice(0, 8);
const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');

const FILE = join(import.meta.dir, '..', 'migrations', '0312_admin_export_link_and_scopes.sql');
const CASE_AND_REPORT = [
  'cases.assign',
  'cases.claim',
  'cases.read',
  'reports.action',
  'reports.read',
];

/** The file's guard: its one `DO $$ ... END $$;` block. */
const guardBlock = (): string => {
  const text = readFileSync(FILE, 'utf8');
  const start = text.indexOf('DO $$');
  const end = text.indexOf('END $$;', start);
  if (start < 0 || end < 0) throw new Error('0312 has no DO block');
  return text.slice(start, end + 'END $$;'.length);
};

type Tx = postgres.TransactionSql;
class Rollback extends Error {}

/** Runs `body` as the migration role and rolls back; answers what it returned. */
const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/**
 * The guard's error message (null when it passes) and the notices it raised; inside a savepoint,
 * so `tx` lives on.
 */
const guardOutcome = async (tx: Tx): Promise<{ error: string | null; notices: string[] }> => {
  await tx.unsafe('SAVEPOINT guard');
  const from = notices.length;
  try {
    await tx.unsafe(guardBlock());
    await tx.unsafe('RELEASE SAVEPOINT guard');
    return { error: null, notices: notices.slice(from) };
  } catch (error) {
    await tx.unsafe('ROLLBACK TO SAVEPOINT guard');
    return { error: (error as Error).message, notices: notices.slice(from) };
  }
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)(
  '0312 · export link life, newsletter step-up, no city scope on cases and reports (P-1043)',
  () => {
    test('admin.export_link_ttl_minutes 60 (5 to 60 minutes), not public, in the admin group', async () => {
      const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key, source_ref
        FROM remote_config WHERE key = 'admin.export_link_ttl_minutes'`;
      expect([...rows]).toEqual([
        {
          key: 'admin.export_link_ttl_minutes',
          value: 60,
          value_type: 'int',
          is_public: false,
          min: 5,
          max: 60,
          unit: 'minutes',
          group_key: 'admin',
          source_ref: 'TRX-819',
        },
      ]);
    });

    test('newsletter.export needs a fresh step-up, and still a reason and a second admin', async () => {
      const [row] = await owner<{ reauth: boolean; reason: boolean; approval: boolean }[]>`
      SELECT requires_reauth AS reauth, requires_reason AS reason, requires_approval AS approval
        FROM admin_permissions WHERE key = 'newsletter.export'`;
      expect(row).toEqual({ reauth: true, reason: true, approval: true });
    });

    test('the case and report permissions allow no city scope; their other scopes are kept', async () => {
      const rows = await owner<{ key: string; scopes: string[] }[]>`
      SELECT key, allowed_scopes::text[] AS scopes FROM admin_permissions
       WHERE key IN ${owner(CASE_AND_REPORT)} ORDER BY key`;
      expect(rows.map((row) => ({ key: row.key, scopes: [...row.scopes].sort() }))).toEqual([
        { key: 'cases.assign', scopes: ['country', 'global', 'queue'] },
        { key: 'cases.claim', scopes: ['country', 'global', 'queue'] },
        { key: 'cases.read', scopes: ['country', 'global', 'queue'] },
        { key: 'reports.action', scopes: ['country', 'global', 'queue'] },
        { key: 'reports.read', scopes: ['country', 'global', 'queue'] },
      ]);
      // Other permissions keep their city scope (users.read, safety.escalations).
      const [kept] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_permissions
       WHERE key IN ('users.read', 'safety.escalations') AND 'city' = ANY (allowed_scopes)`;
      expect(kept?.n).toBe(2);
    });

    test('P-1043 (TRX-819): the guard stops the file only on a live city grant of a role whose every permission loses city; a mixed role passes with a NOTICE; revoked grants pass', async () => {
      const outcome = await rolledBack(async (tx) => {
        const [admin] = await tx<{ id: string }[]>`
          INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
          VALUES (${`p1043-city-${run}@1minit.com`}, 'Synthetic City Admin', 'City', 'active',
                  'synthetic-not-a-hash')
          RETURNING id`;
        const roleOf = async (key: string, permissions: string[]) => {
          const roleKey = `p_${key}_${letters}`;
          const [made] = await tx<{ id: string }[]>`
            INSERT INTO admin_roles (key, name, description)
            VALUES (${roleKey}, ${`Test ${key}`}, 'A role made by the 0312 test')
            RETURNING id`;
          for (const permission of permissions) {
            await tx`INSERT INTO admin_role_permissions (role_id, permission_key)
                     VALUES (${made!.id}, ${permission})`;
          }
          return { id: made!.id, key: roleKey };
        };
        const grant = async (roleId: string, revoked = false) => {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value, revoked_at)
            VALUES (${admin!.id}, ${roleId}, 'city', '1', ${revoked ? new Date() : null})
            RETURNING id`;
          return row!.id;
        };
        /** This test's notices: those naming one of its grants. */
        const mineOf = (said: string[], grants: string[]) =>
          said.filter((line) => grants.some((id) => line.includes(id)));
        const blocking = (said: string[]) =>
          said.filter((line) => line.endsWith('blocks this migration')).length;

        // A mixed role (users.read still allows city) with cases.read and reports.read: kept,
        // named in a NOTICE. A revoked city grant of a case-only role: not seen at all.
        const mixed = await roleOf('citymixed', ['users.read', 'cases.read', 'reports.read']);
        const caseOnly = await roleOf('citycases', [
          'cases.read',
          'reports.read',
          'approvals.read',
        ]);
        const mixedGrant = await grant(mixed.id);
        const revokedGrant = await grant(caseOnly.id, true);
        const first = await guardOutcome(tx);
        // A live city grant of the role whose every permission loses city: stopped.
        const liveGrant = await grant(caseOnly.id);
        const second = await guardOutcome(tx);
        const grants = [mixedGrant, revokedGrant, liveGrant];
        return {
          mixedGrant,
          liveGrant,
          admin: admin!.id,
          mixedKey: mixed.key,
          caseKey: caseOnly.key,
          first: {
            // Other suites' city grants may block on a shared database; this one never does.
            blockedByOthers: blocking(first.notices) > 0,
            error: first.error,
            mine: mineOf(first.notices, grants),
          },
          second: {
            error: second.error,
            blocking: blocking(second.notices),
            mine: mineOf(second.notices, grants),
          },
        };
      });
      const kept = `P-1043 (TRX-819): city grant ${outcome.mixedGrant} (admin ${outcome.admin}, role ${outcome.mixedKey}) holds cases.read, reports.read; another permission of the role still allows city: kept`;
      const blocks = `P-1043 (TRX-819): city grant ${outcome.liveGrant} (admin ${outcome.admin}, role ${outcome.caseKey}) holds cases.read, reports.read; every permission of the role loses city: blocks this migration`;
      expect(outcome.first.mine).toEqual([kept]);
      if (!outcome.first.blockedByOthers) expect(outcome.first.error).toBeNull();
      expect(outcome.second.mine.sort()).toEqual([blocks, kept].sort());
      expect(outcome.second.blocking).toBeGreaterThanOrEqual(1);
      expect(outcome.second.error).toBe(
        `P-1043 (TRX-819): ${outcome.second.blocking} live city-scoped grant(s) of a role whose every permission loses city (see the notices); revoke or re-scope them before this migration`,
      );
    });
  },
);
