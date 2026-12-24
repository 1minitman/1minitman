import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0266_backfill_member_country.sql (P-0950, TRX-725, GAP-MOD03-116): the member's
// home country filled from profiles.country where it was null, on users and on each snapshot
// copied from it (moderation_cases, analytics_events), with a value already set left alone and
// updated_at unmoved. The file's statements run on rows seeded inside a transaction that is always
// rolled back, as change-set-0029.test.ts does, so no other suite sees them.
const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

const statements = readFileSync(
  new URL('../migrations/0266_backfill_member_country.sql', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => !line.startsWith('--'))
  .join('\n')
  .split(';')
  .map((statement) => statement.trim())
  .filter(Boolean);

describe.skipIf(!ready)('0266 · the member country backfill (P-0950)', () => {
  const migrator = postgres(url ?? '', { max: 1, onnotice: () => {} });
  afterAll(() => migrator.end());

  test('each null is filled from the profile: users, moderation_cases and analytics_events; set values and updated_at stay', async () => {
    expect(statements).toHaveLength(8);
    const result = await migrator
      .begin(async (tx) => {
        const member = async (
          country: string | null,
          profileCountry: string | null | undefined,
        ) => {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO users (email, first_name, country, updated_at)
            VALUES (${`p0950-${crypto.randomUUID()}@example.test`}, 'Synthetic', ${country},
                    now() - interval '10 days')
            RETURNING id::text AS id`;
          if (profileCountry !== undefined) {
            await tx`
              INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                                    country)
              VALUES (${row!.id}, 'Synthetic', DATE '1995-01-01', 'man', 'women', 'long_term',
                      ${profileCountry})`;
          }
          return row!.id;
        };
        const unset = await member(null, 'NG'); // the defect: never written
        const rectified = await member('KE', 'NG'); // an admin's rectify: kept
        const noProfile = await member(null, undefined); // nothing to fill from
        const blankProfile = await member(null, null);
        const caseOf = async (subject: string, country: string | null) => {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO moderation_cases (kind, source_table, source_id, subject_user_id, country,
                                          sla_due_at, updated_at)
            VALUES ('report', 'reports', gen_random_uuid(), ${subject}, ${country},
                    now() + interval '1 day', now() - interval '10 days')
            RETURNING id::text AS id`;
          return row!.id;
        };
        const nullCase = await caseOf(unset, null);
        const ownCase = await caseOf(unset, 'GH');
        const eventOf = async (user: string, country: string | null) => {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO analytics_events (occurred_at, user_id, event_name, country)
            VALUES (now(), ${user}, 'test.p0950', ${country})
            RETURNING id::text AS id`;
          return row!.id;
        };
        const nullEvent = await eventOf(unset, null);
        const ownEvent = await eventOf(rectified, 'GB');

        for (const statement of statements) await tx.unsafe(statement);

        const users = await tx<{ id: string; country: string | null; old: boolean }[]>`
          SELECT id::text AS id, country::text AS country,
                 updated_at < now() - interval '9 days' AS old
            FROM users WHERE id IN (${unset}, ${rectified}, ${noProfile}, ${blankProfile})`;
        const cases = await tx<{ id: string; country: string | null; old: boolean }[]>`
          SELECT id::text AS id, country::text AS country,
                 updated_at < now() - interval '9 days' AS old
            FROM moderation_cases WHERE id IN (${nullCase}, ${ownCase})`;
        const events = await tx<{ id: string; country: string | null }[]>`
          SELECT id::text AS id, country::text AS country
            FROM analytics_events WHERE id IN (${nullEvent}, ${ownEvent})`;
        const by = <T extends { id: string }>(rows: readonly T[]) =>
          Object.fromEntries(rows.map(({ id, ...rest }) => [id, rest]));
        throw Object.assign(new Error('rollback'), {
          seen: {
            users: by(users),
            cases: by(cases),
            events: by(events),
            ids: {
              unset,
              rectified,
              noProfile,
              blankProfile,
              nullCase,
              ownCase,
              nullEvent,
              ownEvent,
            },
          },
        });
      })
      .catch((error: { seen?: unknown }) => {
        if (!error.seen) throw error;
        return error.seen as {
          users: Record<string, { country: string | null; old: boolean }>;
          cases: Record<string, { country: string | null; old: boolean }>;
          events: Record<string, { country: string | null }>;
          ids: Record<string, string>;
        };
      });
    const { users, cases, events, ids } = result;
    expect({
      unset: users[ids.unset!],
      rectified: users[ids.rectified!],
      noProfile: users[ids.noProfile!],
      blankProfile: users[ids.blankProfile!],
      nullCase: cases[ids.nullCase!],
      ownCase: cases[ids.ownCase!],
      nullEvent: events[ids.nullEvent!],
      ownEvent: events[ids.ownEvent!],
    }).toEqual({
      unset: { country: 'NG', old: true },
      rectified: { country: 'KE', old: true },
      noProfile: { country: null, old: true },
      blankProfile: { country: null, old: true },
      nullCase: { country: 'NG', old: true },
      ownCase: { country: 'GH', old: true },
      nullEvent: { country: 'NG' },
      ownEvent: { country: 'GB' },
    });
  });

  test('the file locks every table whose triggers it switches off, first, and the migrator accepts the lock', async () => {
    const disabled = statements
      .map((statement) => /^ALTER TABLE (\w+) DISABLE TRIGGER/.exec(statement)?.[1])
      .filter((table): table is string => table !== undefined);
    expect(disabled).toEqual(['users', 'moderation_cases']);
    expect(statements[0]).toBe(`LOCK TABLE ${disabled.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
    // The migrator sends a file as one simple-protocol query (an implicit transaction block), where
    // LOCK TABLE is allowed; outside any transaction block it is refused. Nothing here writes.
    const results = (await migrator
      .unsafe(`${statements[0]};\nSELECT 'locked' AS state`)
      .simple()) as unknown as readonly (readonly { state?: string }[])[];
    expect(results.map((rows) => [...rows])).toEqual([[], [{ state: 'locked' }]]);
  });
});
