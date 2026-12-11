import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0031_announcement_dismissals.sql (MOD-11-API-05c-b; TRX-037, TRX-174;
// GAP-MOD11-04, -47) on a real database: the member API login reads, writes and deletes only its
// own dismissals, and the rows go with the member or the announcement. Every row written here is
// synthetic and removed again.
const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const made = { users: [] as string[], announcements: [] as string[] };

type Tx = postgres.TransactionSql;
const asMember = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
  api.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    return run(tx);
  }) as Promise<T>;
const refused = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (reason: unknown) => (reason as { code?: string }).code,
  );

const newMember = async () => {
  const [user] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    VALUES (${`sc0031-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10)
    RETURNING id`;
  made.users.push(user!.id);
  return user!.id;
};
const newAnnouncement = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO in_app_announcements (title_key, body_key, placement, audience, starts_at)
    VALUES ('t.sc0031.title', 't.sc0031.body', ARRAY['inbox'], '{"roles":["BASIC"]}', now())
    RETURNING id`;
  made.announcements.push(row!.id);
  return row!.id;
};
const dismiss = (tx: Tx, userId: string, announcementId: string) =>
  tx`INSERT INTO announcement_dismissals (user_id, announcement_id)
     VALUES (${userId}, ${announcementId})`;
const count = async (where: { user?: string; announcement?: string }) => {
  const [row] = await worker<{ n: number }[]>`
    SELECT count(*)::int AS n FROM announcement_dismissals
     WHERE (${where.user ?? null}::uuid IS NULL OR user_id = ${where.user ?? null}::uuid)
       AND (${where.announcement ?? null}::uuid IS NULL
            OR announcement_id = ${where.announcement ?? null}::uuid)`;
  return row!.n;
};

afterAll(async () => {
  if (ready) {
    await worker`DELETE FROM in_app_announcements WHERE id = ANY(${made.announcements})`;
    if (made.users.length) {
      await withSharedTablesLock(() => worker`DELETE FROM users WHERE id = ANY(${made.users})`);
    }
  }
  await Promise.all([api.end(), worker.end()]);
}, 120_000);

describe.skipIf(!ready)('migration 0031: announcement_dismissals', () => {
  test('has row-level security with one own-rows policy for every command', async () => {
    const [table] = await worker<{ rls: boolean }[]>`
      SELECT relrowsecurity AS rls FROM pg_class WHERE relname = 'announcement_dismissals'`;
    expect(table?.rls).toBe(true);
    const policies = await worker<{ name: string; cmd: string; qual: string; check: string }[]>`
      SELECT policyname AS name, cmd, qual, with_check AS check FROM pg_policies
       WHERE tablename = 'announcement_dismissals'`;
    expect([...policies]).toEqual([
      {
        name: 'announcement_dismissals_own',
        cmd: 'ALL',
        qual: '(user_id = app_current_user_id())',
        check: '(user_id = app_current_user_id())',
      },
    ]);
  });

  test('a member writes, reads and deletes their own dismissal', async () => {
    const me = await newMember();
    const id = await newAnnouncement();
    await asMember(me, (tx) => dismiss(tx, me, id));
    const seen = await asMember(
      me,
      (tx) => tx<{ id: string }[]>`SELECT announcement_id AS id FROM announcement_dismissals`,
    );
    expect(seen.map((row) => row.id)).toEqual([id]);
    await asMember(
      me,
      (tx) => tx`DELETE FROM announcement_dismissals WHERE announcement_id = ${id}`,
    );
    expect(await count({ user: me })).toBe(0);
  });

  test("a member neither sees, writes, changes nor deletes another member's dismissals", async () => {
    const me = await newMember();
    const other = await newMember();
    const id = await newAnnouncement();
    await asMember(other, (tx) => dismiss(tx, other, id));

    const seen = await asMember(me, (tx) => tx`SELECT * FROM announcement_dismissals`);
    expect(seen).toHaveLength(0);
    expect(await refused(asMember(me, (tx) => dismiss(tx, other, id)))).toBe('42501');
    await asMember(
      me,
      (tx) => tx`UPDATE announcement_dismissals SET dismissed_at = now() WHERE user_id = ${other}`,
    );
    await asMember(me, (tx) => tx`DELETE FROM announcement_dismissals WHERE user_id = ${other}`);
    expect(await count({ user: other })).toBe(1);
    // Moving one's own row to another member is refused too.
    await asMember(me, (tx) => dismiss(tx, me, id));
    expect(
      await refused(
        asMember(
          me,
          (tx) => tx`UPDATE announcement_dismissals SET user_id = ${other}
                                 WHERE user_id = ${me}`,
        ),
      ),
    ).toBe('42501');
  });

  test('without a member context nothing is read or written', async () => {
    const me = await newMember();
    const id = await newAnnouncement();
    await asMember(me, (tx) => dismiss(tx, me, id));
    expect(await api.begin((tx) => tx`SELECT * FROM announcement_dismissals`)).toHaveLength(0);
    expect(await refused(api.begin((tx) => dismiss(tx, me, id)))).toBe('42501');
  });

  test('one row per member and announcement; rows go with either', async () => {
    const me = await newMember();
    const id = await newAnnouncement();
    await worker`INSERT INTO announcement_dismissals (user_id, announcement_id) VALUES (${me}, ${id})`;
    expect(
      await refused(worker`INSERT INTO announcement_dismissals (user_id, announcement_id)
                           VALUES (${me}, ${id})`),
    ).toBe('23505');
    await worker`DELETE FROM in_app_announcements WHERE id = ${id}`;
    expect(await count({ announcement: id })).toBe(0);

    const gone = await newMember();
    const kept = await newAnnouncement();
    await worker`INSERT INTO announcement_dismissals (user_id, announcement_id)
                 VALUES (${gone}, ${kept})`;
    await withSharedTablesLock(() => worker`DELETE FROM users WHERE id = ${gone}`);
    expect(await count({ announcement: kept })).toBe(0);
  }, 120_000);
});
