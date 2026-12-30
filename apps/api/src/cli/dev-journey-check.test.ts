import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { runDevJourneyCheck, type JourneyState } from './dev-journey-check';
import { runDevMemberSeed } from './dev-member-seed';
import type { Io } from './local-tools';

// P-0973 (TRX-748): `dev-journey-check`, the journey runner's read of the local database. Its
// guards are dev-fixtures' (local-tools.ts); these prove it reaches them, and that on a local
// database it answers one JSON line.

const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && ownerUrl && redisUrl);

const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l) };
  return { io, out, err };
};

const LOCAL_SOURCE = {
  APP_ENV: 'local',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  ADMIN_DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  DATABASE_MIGRATION_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

describe('dev-journey-check refuses before any connection', () => {
  test('P-1229: a --text-prefix under 8 characters: exit 2, nothing on stdout', async () => {
    const { io, out, err } = capture();
    expect(
      await runDevJourneyCheck(
        ['--member', 'someone@example.test', '--text-prefix', 'short'],
        LOCAL_SOURCE,
        io,
      ),
    ).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('--text-prefix');
  });

  test('an address outside @example.test, or none: exit 2, nothing on stdout', async () => {
    for (const argv of [['--member', 'someone@gmail.com'], [], ['--other', 'x']]) {
      const { io, out } = capture();
      expect(await runDevJourneyCheck(argv, LOCAL_SOURCE, io)).toBe(2);
      expect(out).toEqual([]);
    }
  });

  test('outside APP_ENV=local: exit 1', async () => {
    const { io, out, err } = capture();
    expect(
      await runDevJourneyCheck(
        ['--member', 'a@example.test'],
        {
          ...LOCAL_SOURCE,
          APP_ENV: 'staging',
        },
        io,
      ),
    ).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('APP_ENV');
  });

  test('a database that is not on this machine: exit 1', async () => {
    const { io, out } = capture();
    expect(
      await runDevJourneyCheck(
        ['--member', 'a@example.test'],
        {
          ...LOCAL_SOURCE,
          DATABASE_MIGRATION_URL: 'postgres://u:p@db.example.com:5432/db',
        },
        io,
      ),
    ).toBe(1);
    expect(out).toEqual([]);
  });

  test('a database that reports a hosted environment: exit 1', async () => {
    const { io, out } = capture();
    expect(
      await runDevJourneyCheck(
        ['--member', 'a@example.test'],
        LOCAL_SOURCE,
        io,
        async () => 'staging',
      ),
    ).toBe(1);
    expect(out).toEqual([]);
  });
});

describe.skipIf(!ready)('dev-journey-check on PostgreSQL', () => {
  const email = `journey.check.${crypto.randomUUID().slice(0, 8)}@example.test`;
  const source = { ...process.env, APP_ENV: 'local' };
  afterAll(async () => {
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    try {
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        const ids = (
          await tx<{ id: string }[]>`SELECT id::text AS id FROM users WHERE email = ${email}`
        ).map((row) => row.id);
        if (ids.length === 0) return;
        await tx`DELETE FROM messages WHERE sender_id = ANY(${ids}::uuid[])`;
        await tx`DELETE FROM profiles WHERE user_id = ANY(${ids}::uuid[])`;
        await tx`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
      });
    } finally {
      await owner.end();
    }
  });

  test('a member the seed wrote: active, no photo, reactions, reports or blocks yet', async () => {
    const seeded = capture();
    expect(await runDevMemberSeed(['--email', email], source, seeded.io)).toBe(0);
    const { io, out } = capture();
    expect(await runDevJourneyCheck(['--member', email], source, io)).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({
      status: 'active',
      mainMediaId: null,
      reactions: {},
      reports: 0,
      blocks: 0,
    });
  });

  test('P-1229: --text-prefix lists the bodies with the marker, oldest first, a second copy too', async () => {
    const marker = `p1229-${crypto.randomUUID().slice(0, 8)}`;
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    try {
      await owner.begin(async (tx) => {
        // The conversation is not needed to read bodies: foreign keys are off for these rows.
        await tx`SET LOCAL session_replication_role = replica`;
        const conversation = crypto.randomUUID();
        const rows: [string, number][] = [
          [`${marker} two`, 2],
          [`${marker} one`, 1],
          ['another text altogether', 3],
          [`${marker} two`, 4],
        ];
        for (const [body, second] of rows) {
          await tx`
            INSERT INTO messages (conversation_id, sender_id, body, created_at)
            VALUES (${conversation}::uuid, member_id_by_email(${email}), ${body},
                    now() - interval '1 minute' + make_interval(secs => ${second}))`;
        }
      });
    } finally {
      await owner.end();
    }
    const { io, out } = capture();
    expect(await runDevJourneyCheck(['--member', email, '--text-prefix', marker], source, io)).toBe(
      0,
    );
    expect((JSON.parse(out[0]!) as JourneyState).sentTexts).toEqual([
      `${marker} one`,
      `${marker} two`,
      `${marker} two`,
    ]);
    // Without the option the list is empty.
    const plain = capture();
    expect(await runDevJourneyCheck(['--member', email], source, plain.io)).toBe(0);
    expect((JSON.parse(plain.out[0]!) as JourneyState).sentTexts).toEqual([]);
  });

  test('an unknown member: one JSON line, no status, the live city', async () => {
    const { io, out } = capture();
    const source = { ...process.env, APP_ENV: 'local' };
    expect(
      await runDevJourneyCheck(
        ['--member', `nobody.${crypto.randomUUID().slice(0, 8)}@example.test`],
        source,
        io,
      ),
    ).toBe(0);
    expect(out).toHaveLength(1);
    const state = JSON.parse(out[0]!) as Record<string, unknown>;
    expect(state).toMatchObject({
      status: null,
      bio: null,
      mainMediaId: null,
      reactions: {},
      reports: 0,
      blocks: 0,
    });
    expect(typeof state.liveCityId).toBe('number');
  });
});
