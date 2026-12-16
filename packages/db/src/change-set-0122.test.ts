import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0122_session_client_kind.sql (MOD-03-API-followup-session-client-kind, P-0517,
// TRX-303): `sessions.client_kind` is web or app, has no default (every new session names its
// kind), and never changes, for any login. Rows are committed by the owner and removed after.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const open = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = open(urls.owner);
const logins = { api: open(urls.api), admin: open(urls.admin), worker: open(urls.worker) };
const members: string[] = [];

afterAll(async () => {
  if (members.length > 0) await owner`DELETE FROM users WHERE id = ANY(${members}::uuid[])`;
  await Promise.all([owner.end(), ...Object.values(logins).map((l) => l.end())]);
});

const codeOf = async (run: () => PromiseLike<unknown>) => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const session = async (kind: string | null) => {
  const id = crypto.randomUUID();
  members.push(id);
  await owner`INSERT INTO users (id, email, first_name) VALUES (${id}, ${`s0122-${id}@example.invalid`}, 'Synthetic')`;
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind)
    VALUES (${id}, 'password', now() + interval '1 day', ${kind})
    RETURNING id::text`;
  return { member: id, session: row!.id };
};

describe.skipIf(!ready)('migration 0122: a session records its client kind, once', () => {
  test('web and app are kept; anything else, or none, is refused', async () => {
    expect((await session('web')).session).toBeString();
    expect((await session('app')).session).toBeString();
    expect(await codeOf(() => session('tv'))).toBe('23514');
    expect(await codeOf(() => session(null))).toBe('23502');
    const [column] = await owner<{ default: string | null; nullable: string }[]>`
      SELECT column_default AS default, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'sessions' AND column_name = 'client_kind'`;
    expect(column).toEqual({ default: null, nullable: 'NO' });
  });

  test('no login changes the kind of a session, not even the owner', async () => {
    const { member, session: id } = await session('app');
    for (const login of Object.values(logins)) {
      expect(
        await codeOf(() =>
          login.begin(async (tx) => {
            await tx`SELECT set_config('app.user_id', ${member}, true)`;
            await tx`UPDATE sessions SET client_kind = 'web' WHERE id = ${id}`;
          }),
        ),
      ).toBe('42501');
    }
    expect(
      await codeOf(() => owner`UPDATE sessions SET client_kind = 'web' WHERE id = ${id}`),
    ).toBe('42501');
    // Other columns still change, and setting the same kind is no change.
    expect(
      await codeOf(
        () => owner`UPDATE sessions SET last_used_at = now(), client_kind = 'app' WHERE id = ${id}`,
      ),
    ).toBe('ok');
  });
});
