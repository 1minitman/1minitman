import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createGroupInvitesExpire, GROUP_INVITES_EXPIRE_JOB } from './group-invites-expire';

// MOD-12-WRK-02 (P-0617; TRX-402) on PostgreSQL: `group_invites.expire` turns pending invites past
// `expires_at` into `expired` and nothing else; a rerun changes nothing; batches end where they
// should; two runs at once never take the same row. Each test makes its own synthetic group and
// members; the job is scoped to that group, as the suites share one database.

const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('group_invites.expire', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = randomUUID().slice(0, 8);
  /**
   * Digits as letters, for group names: `ck_groups_name_contact` refuses a name with five digits
   * once its spaces are stripped, which random hex can produce (reviewer-agent, #605).
   */
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const nth = (n: number) => 'abcdefghijklmnopqrstuvwxyz'[n % 26] ?? 'z';
  const users: string[] = [];
  const groups: string[] = [];

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    if (groups.length > 0) {
      await owner`DELETE FROM group_invites WHERE group_id = ANY(${groups}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id = ANY(${groups}::uuid[])`;
      await owner`DELETE FROM groups WHERE id = ANY(${groups}::uuid[])`;
    }
    if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    await Promise.all([owner.end(), worker.close()]);
  });

  const member = async () => {
    const id = randomUUID();
    users.push(id);
    await owner`INSERT INTO users (id, email, first_name)
                VALUES (${id}, ${`gie-${run}-${id.slice(0, 8)}@example.test`}, 'Test')`;
    return id;
  };
  const group = async () => {
    const ownerId = await member();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
      VALUES (${ownerId}, ${`Expiry ${letters} ${nth(groups.length)}`}, 'active', now())
      RETURNING id::text AS id`;
    groups.push(row!.id);
    return { id: row!.id, ownerId };
  };
  /** An invite to a fresh member, `status`, due `offset` from now (negative: past due). */
  const invite = async (
    g: { id: string; ownerId: string },
    status: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired',
    offset: string,
  ) => {
    const invitee = await member();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO group_invites (group_id, inviter_id, invitee_id, status, created_at, expires_at,
                                 responded_at)
      VALUES (${g.id}, ${g.ownerId}, ${invitee}, ${status}::invite_status_t,
              now() - interval '20 days', now() + ${offset}::interval,
              ${status === 'pending' || status === 'expired' ? null : new Date()})
      RETURNING id::text AS id`;
    return row!.id;
  };
  const statusOf = async (ids: string[]) =>
    (
      await owner<{ id: string; status: string; responded: boolean }[]>`
        SELECT id::text AS id, status::text AS status, responded_at IS NOT NULL AS responded
          FROM group_invites WHERE id = ANY(${ids}::uuid[])`
    ).reduce<Record<string, { status: string; responded: boolean }>>(
      (all, row) => ({ ...all, [row.id]: { status: row.status, responded: row.responded } }),
      {},
    );
  const runJob = async (groupId: string, batchSize?: number) => {
    const logger = recordingLogger();
    const job = createGroupInvitesExpire({
      onlyGroups: [groupId],
      ...(batchSize ? { batchSize } : {}),
    });
    await job.handle({}, { database: worker, logger });
    return logger.lines.find((line) => line.message === 'group invites expired')?.fields;
  };

  test('the job name is the catalogued one', () => {
    expect(GROUP_INVITES_EXPIRE_JOB).toBe('group_invites.expire');
  });

  test('only pending and past due become expired; answered ones and future ones are untouched; a rerun changes nothing', async () => {
    const g = await group();
    const due = await invite(g, 'pending', '-1 hour');
    const justDue = await invite(g, 'pending', '-1 second');
    const future = await invite(g, 'pending', '1 hour');
    const accepted = await invite(g, 'accepted', '-1 hour');
    const declined = await invite(g, 'declined', '-1 hour');
    const revoked = await invite(g, 'revoked', '-1 hour');
    const ids = [due, justDue, future, accepted, declined, revoked];

    expect(await runJob(g.id)).toEqual({ expired: 2, batches: 1 });
    expect(await statusOf(ids)).toEqual({
      [due]: { status: 'expired', responded: false },
      [justDue]: { status: 'expired', responded: false },
      [future]: { status: 'pending', responded: false },
      [accepted]: { status: 'accepted', responded: true },
      [declined]: { status: 'declined', responded: true },
      [revoked]: { status: 'revoked', responded: true },
    });

    // Idempotent: nothing left to do.
    expect(await runJob(g.id)).toEqual({ expired: 0, batches: 1 });
    expect((await statusOf(ids))[future]).toEqual({ status: 'pending', responded: false });
  });

  test('batches: five due with a batch of two take three batches and expire all five', async () => {
    const g = await group();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await invite(g, 'pending', `-${i + 1} hours`));
    expect(await runJob(g.id, 2)).toEqual({ expired: 5, batches: 3 });
    expect(Object.values(await statusOf(ids)).every((row) => row.status === 'expired')).toBe(true);
  });

  test('an exact batch: four due with a batch of two end on an empty third batch', async () => {
    const g = await group();
    for (let i = 0; i < 4; i += 1) await invite(g, 'pending', `-${i + 1} hours`);
    expect(await runJob(g.id, 2)).toEqual({ expired: 4, batches: 3 });
  });

  test('two runs at once never expire the same invite twice', async () => {
    const g = await group();
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) ids.push(await invite(g, 'pending', `-${i + 1} hours`));
    const [a, b] = await Promise.all([runJob(g.id, 1), runJob(g.id, 1)]);
    expect((a!.expired as number) + (b!.expired as number)).toBe(6);
    expect(Object.values(await statusOf(ids)).every((row) => row.status === 'expired')).toBe(true);
  });

  test('a freed slot: once expired, the same member can be invited to the group again', async () => {
    const g = await group();
    const invitee = await member();
    await owner`
      INSERT INTO group_invites (group_id, inviter_id, invitee_id, created_at, expires_at)
      VALUES (${g.id}, ${g.ownerId}, ${invitee}, now() - interval '20 days', now() - interval '1 hour')`;
    await runJob(g.id);
    await owner`
      INSERT INTO group_invites (group_id, inviter_id, invitee_id)
      VALUES (${g.id}, ${g.ownerId}, ${invitee})`;
    const [count] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM group_invites
       WHERE group_id = ${g.id} AND invitee_id = ${invitee} AND status = 'pending'`;
    expect(count!.n).toBe(1);
  });
});
