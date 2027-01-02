import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { postgresAccountStatus, postgresSessionRevocation } from './infrastructure/account-status';

// P-1395 (TRX-1170): the member guard's one status read also says whether the token's session was
// revoked, so the database refuses a revoked session whatever the Redis deny list holds; the
// realtime gateway reads the same column. The read stays two primary-key lookups in one query.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(databaseUrl && adminUrl);
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10);

describe.skipIf(!ready)('account status and session revocation (P-1395)', () => {
  let database: Database;
  let admin: Database;
  const members: string[] = [];

  beforeAll(() => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    if (members.length > 0) {
      await admin.db.execute(sql`
        DELETE FROM sessions WHERE user_id = ANY(${`{${members.join(',')}}`}::uuid[])`);
      await admin.db.execute(sql`
        DELETE FROM users WHERE id = ANY(${`{${members.join(',')}}`}::uuid[])`);
    }
    await database.close();
    await admin.close();
  });

  const member = async () => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`status.${run}.${members.length}@example.test`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`);
    members.push(row!.id);
    return row!.id;
  };
  const session = async (userId: string, revoked: boolean) => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO sessions (user_id, auth_method, client_kind, absolute_expires_at, revoked_at, revoke_reason)
      VALUES (${userId}, 'password', 'app', now() + interval '30 days',
              ${revoked ? sql`now()` : sql`NULL`}, ${revoked ? 'sign_out' : null})
      RETURNING id::text AS id`);
    return row!.id;
  };

  test('a live session reads the status; a revoked one reads session_ended, at the guard and the gateway', async () => {
    const id = await member();
    const live = await session(id, false);
    const ended = await session(id, true);
    const status = postgresAccountStatus(database);
    const revocations = postgresSessionRevocation(database);
    expect({
      live: await status.statusOf(id, live),
      ended: await status.statusOf(id, ended),
      none: await status.statusOf(id),
      // Another member's session id never ends this member's read.
      foreign: await status.statusOf(await member(), ended),
      gatewayLive: await revocations.isRevoked(live),
      gatewayEnded: await revocations.isRevoked(ended),
    }).toEqual({
      live: 'active',
      ended: 'session_ended',
      none: 'active',
      foreign: 'active',
      gatewayLive: false,
      gatewayEnded: true,
    });
  });

  test('the read is one query of two primary-key lookups (users_pkey, sessions_pkey)', async () => {
    const id = await member();
    const live = await session(id, false);
    const plan = await admin.db.transaction(async (tx) => {
      // Tiny test tables would be scanned; with scans off the planner shows the index it has.
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`
        EXPLAIN SELECT u.status::text AS status, u.deleted_at IS NOT NULL AS gone,
                       s.revoked_at IS NOT NULL AS ended
                  FROM users u
                  LEFT JOIN sessions s ON s.id = ${live}::uuid AND s.user_id = u.id
                 WHERE u.id = ${id}::uuid`);
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    });
    // P-1470 (TRX-1245): the planner may read a primary key by an Index Scan ("using users_pkey")
    // or a Bitmap Index Scan ("on users_pkey"); either is the one-row lookup this proves. What must
    // never appear is a sequential scan.
    const usesIndex = (index: string) =>
      plan
        .split('\n')
        .some(
          (line) => `${line} `.includes(`using ${index} `) || `${line} `.includes(`on ${index} `),
        );
    expect({ users: usesIndex('users_pkey'), sessions: usesIndex('sessions_pkey') }).toEqual({
      users: true,
      sessions: true,
    });
    expect(plan).not.toContain('Seq Scan');
  });
});
