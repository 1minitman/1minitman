import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Migration 0276 (P-0962, TRX-737): redeem_beta_invite() runs as its owner, so the member API's
// login (app_api) needs no privilege on beta_invites, and the function holds the member to their
// own account: p_user must be app.user_id (set by withMemberTx on the sign-up path), else 42501.
// The member login can no longer read the table at all. Rows are this run's and removed after.

const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('redeem_beta_invite() as the member, after 0276 (P-0962)', () => {
  const member = postgres(urls.member ?? '', { max: 1, onnotice: () => {} });
  const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
  const run = randomBytes(4).toString('hex');
  const users: string[] = [];
  const invites: string[] = [];

  afterAll(async () => {
    await owner`DELETE FROM beta_invites WHERE id = ANY(${invites}::uuid[])`;
    await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    await Promise.all([member.end(), owner.end()]);
  });

  const user = async (label: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email) VALUES (${`beta0276.${label}.${run}@example.test`})
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };
  /** A sent invite; returns its code's hash, as the API hashes a code. */
  const invite = async () => {
    const code = randomBytes(6).toString('hex');
    const hash = createHash('sha256').update(code).digest();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO beta_invites (identifier_hash, city_id, code_hash, expires_at)
      SELECT ${createHash('sha256').update(`id-${code}`).digest()}, id, ${hash},
             now() + interval '1 day'
        FROM cities ORDER BY id LIMIT 1
      RETURNING id::text AS id`;
    invites.push(row!.id);
    return { id: row!.id, hash };
  };
  /** As the member login, in a transaction with app.user_id set to `as` (or none). */
  const asMember = <T>(as: string | null, run: (tx: postgres.TransactionSql) => Promise<T>) =>
    member.begin(async (tx) => {
      if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
      return run(tx);
    });
  const code = (pending: Promise<unknown>) =>
    pending.then(
      () => 'ok',
      (error: unknown) => (error as { code?: string }).code ?? 'error',
    );

  test('the member redeems for themselves; the row is marked as theirs', async () => {
    const ada = await user('ada');
    const { id, hash } = await invite();
    const [row] = await asMember(
      ada,
      (tx) => tx<{ redeemed: string }[]>`
      SELECT redeem_beta_invite(${hash}, ${ada}::uuid)::text AS redeemed`,
    );
    expect(row!.redeemed).toBe(id);
    const [after] = await owner<{ status: string; by: string }[]>`
      SELECT status::text AS status, redeemed_by::text AS by FROM beta_invites WHERE id = ${id}::uuid`;
    expect({ ...after }).toEqual({ status: 'redeemed', by: ada });
  });

  test('for another account, or with no member set, it refuses with 42501 and changes nothing', async () => {
    const [ada, bola] = [await user('ada2'), await user('bola')];
    const { id, hash } = await invite();
    expect(
      await code(asMember(ada, (tx) => tx`SELECT redeem_beta_invite(${hash}, ${bola}::uuid)`)),
    ).toBe('42501');
    expect(
      await code(asMember(null, (tx) => tx`SELECT redeem_beta_invite(${hash}, ${bola}::uuid)`)),
    ).toBe('42501');
    const [after] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM beta_invites WHERE id = ${id}::uuid`;
    expect(after!.status).toBe('sent');
  });

  test('the refusals the sign-up path reads still come through: unknown and used', async () => {
    const ada = await user('ada3');
    expect(
      await code(
        asMember(ada, (tx) => tx`SELECT redeem_beta_invite(${randomBytes(32)}, ${ada}::uuid)`),
      ),
    ).toBe('P0002');
    const { hash } = await invite();
    await asMember(ada, (tx) => tx`SELECT redeem_beta_invite(${hash}, ${ada}::uuid)`);
    expect(
      await code(asMember(ada, (tx) => tx`SELECT redeem_beta_invite(${hash}, ${ada}::uuid)`)),
    ).toBe('23514');
  });

  test('the member login cannot read or change beta_invites directly', async () => {
    const ada = await user('ada4');
    expect(await code(asMember(ada, (tx) => tx`SELECT 1 FROM beta_invites LIMIT 1`))).toBe('42501');
    expect(
      await code(asMember(ada, (tx) => tx`UPDATE beta_invites SET status = 'revoked' WHERE false`)),
    ).toBe('42501');
  });
});
