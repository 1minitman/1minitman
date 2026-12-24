import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0261_stories_investors.sql (P-0913, TRX-688): the story confirm link's lifetime,
// the relaxed withdrawal CHECK, W08's deep link and the two definers a story share and a partner's
// W08 link go through, the member API's only way into `story_consents`. The routes' answers are
// proven through the API (stories.integration.test.ts).

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const SUBMIT =
  'submit_story(uuid, uuid, uuid, jsonb, bytea, bytea, sha256_hash, sha256_hash, sha256_hash, sha256_hash, cidr, bytea)';
const TOKEN = 'story_partner_token(sha256_hash, text)';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest();

/**
 * One story share straight through the definer; answers its ids, the outcome and each partner's
 * token (`token` is partner 2's). `first` and `second` name the addresses (default: by `run`).
 */
const share = async (run: string, first = `ada.${run}`, second = `obi.${run}`) => {
  const [ids] = await owner<{ id: string; p1: string; p2: string }[]>`
    SELECT uuid_v7()::text AS id, uuid_v7()::text AS p1, uuid_v7()::text AS p2`;
  const token1 = randomBytes(32).toString('base64url');
  const token = randomBytes(32).toString('base64url');
  const [row] = await owner<{ outcome: string; reference: string | null }[]>`
    SELECT outcome, reference FROM submit_story(${ids!.id}::uuid, ${ids!.p1}::uuid, ${ids!.p2}::uuid,
      ${JSON.stringify({
        partner1_name: 'Ada',
        partner1_email: `Ada.${run}@Example.test`,
        partner2_name: 'Obi',
        how_you_met: 'At a friend’s wedding in Lagos.',
        locale: 'en',
      })}::text::jsonb,
      ${Buffer.from('sealed-1')}, ${Buffer.from('sealed-2')},
      ${sha(`${first}@example.test`)}, ${sha(`${second}@example.test`)},
      ${sha(token1)}, ${sha(token)}, '198.51.100.0/24'::cidr, NULL)`;
  return { ...ids!, token1, token, outcome: row!.outcome, reference: row!.reference };
};

const act = async (token: string, action: string) => {
  const [row] = await owner<{ outcome: string }[]>`
    SELECT story_partner_token(${sha(token)}, ${action}) AS outcome`;
  return row!.outcome;
};

const consent = async (id: string) => {
  const [row] = await owner<
    { confirmed: boolean; withdrawn: boolean; token: boolean; partner_no: number }[]
  >`
    SELECT confirmed_at IS NOT NULL AS confirmed, withdrawn_at IS NOT NULL AS withdrawn,
           confirm_token_hash IS NOT NULL AS token, partner_no
      FROM story_consents WHERE id = ${id}::uuid`;
  return row!;
};

const cleanUp = (id: string) => owner`DELETE FROM contact_submissions WHERE id = ${id}::uuid`;

describe.skipIf(!ready)('0261 · stories and investors (P-0913)', () => {
  test('stories.confirm_token_days: 7 days, server-only, 1 to 30', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT value, is_public, value_type, min_value::int AS min, max_value::int AS max, unit
        FROM remote_config WHERE key = 'stories.confirm_token_days'`;
    expect({ ...row }).toEqual({
      value: 7,
      is_public: false,
      value_type: 'int',
      min: 1,
      max: 30,
      unit: 'days',
    });
  });

  test('W08 links to the confirm page with its token', async () => {
    const [row] = await owner<{ deep_link: string }[]>`
      SELECT deep_link FROM notification_templates WHERE code = 'W08'`;
    expect(row!.deep_link).toBe('/stories/confirm?token=:token');
  });

  test('the withdrawal CHECK: the baseline one is gone, ck_story_consents_withdrawn replaces it', async () => {
    const rows = await owner<{ name: string; def: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'story_consents'::regclass AND contype = 'c'
         AND pg_get_constraintdef(oid) LIKE '%withdrawn_at%'`;
    expect([...rows]).toEqual([
      {
        name: 'ck_story_consents_withdrawn',
        def: 'CHECK (((withdrawn_at IS NULL) OR (confirmed_at IS NULL) OR (withdrawn_at >= confirmed_at)))',
      },
    ]);
  });

  test('a withdrawal earlier than the confirmation is refused (23514)', async () => {
    const run = crypto.randomUUID().slice(0, 8);
    const story = await share(run);
    try {
      expect(await act(story.token1, 'confirm')).toBe('confirmed');
      const code = await owner`
        UPDATE story_consents SET withdrawn_at = confirmed_at - interval '1 minute'
         WHERE id = ${story.p1}::uuid`
        .then(() => 'ok')
        .catch((error: { code?: string }) => error.code);
      expect(code).toBe('23514');
    } finally {
      await cleanUp(story.id);
    }
  });

  for (const fn of [SUBMIT, TOKEN]) {
    test(`${fn.split('(')[0]}: a definer with a pinned search_path, for the member API only`, async () => {
      const name = fn.split('(')[0]!;
      const [row] = await owner<Record<string, boolean>[]>`
        SELECT has_function_privilege('app_api', ${fn}, 'EXECUTE') AS api,
               has_function_privilege('app_admin_api', ${fn}, 'EXECUTE') AS admin,
               has_function_privilege('app_worker', ${fn}, 'EXECUTE') AS worker,
               EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                        WHERE p.proname = ${name} AND x.grantee = 0) AS public,
               (SELECT p.prosecdef FROM pg_proc p WHERE p.proname = ${name}) AS definer,
               (SELECT p.proconfig::text FROM pg_proc p WHERE p.proname = ${name})
                 = '{"search_path=public, pg_temp"}' AS pinned`;
      expect({ ...row }).toEqual({
        api: true,
        admin: false,
        worker: false,
        public: false,
        definer: true,
        pinned: true,
      });
    });
  }

  test('submit_story: malformed input and one address for both partners are refused (22023)', async () => {
    const malformed = await owner`
      SELECT * FROM submit_story(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        '{"partner1_name": 1}'::jsonb, '\\x00'::bytea, '\\x00'::bytea, ${sha('a')}, ${sha('b')},
        ${sha('t')}, ${sha('u')}, NULL, NULL)`
      .then(() => 'ok')
      .catch((error: { code?: string }) => error.code);
    expect(malformed).toBe('22023');
    const same = await owner`
      SELECT * FROM submit_story(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        ${JSON.stringify({ partner1_name: 'A', partner1_email: 'a@example.test', partner2_name: 'B', how_you_met: 'x', locale: 'en' })}::text::jsonb,
        '\\x00'::bytea, '\\x00'::bytea, ${sha('a')}, ${sha('a')}, ${sha('t')}, ${sha('u')}, NULL, NULL)`
      .then(() => 'ok')
      .catch((error: { code?: string }) => error.code);
    expect(same).toBe('22023');
  });

  test('submit_story: the submission and both partners, each unconfirmed and holding its own token (H1)', async () => {
    const run = crypto.randomUUID().slice(0, 8);
    const story = await share(run);
    try {
      expect(story.reference).toMatch(/^W-\d+$/);
      const [row] = await owner<
        { kind: string; email: string; message: string; retained: boolean }[]
      >`
        SELECT kind::text, email::text, message,
               retention_until > now() + interval '23 months' AS retained
          FROM contact_submissions WHERE id = ${story.id}::uuid`;
      expect({ ...row }).toEqual({
        kind: 'story',
        email: `ada.${run}@example.test`,
        message: 'At a friend’s wedding in Lagos.',
        retained: true,
      });
      expect(story.outcome).toBe('submitted');
      expect(await consent(story.p1)).toEqual({
        confirmed: false,
        withdrawn: false,
        token: true,
        partner_no: 1,
      });
      expect(await consent(story.p2)).toEqual({
        confirmed: false,
        withdrawn: false,
        token: true,
        partner_no: 2,
      });
    } finally {
      await cleanUp(story.id);
    }
  });

  test('submit_story: an address with a pending link, as either partner, is suppressed and nothing is written (H2)', async () => {
    const run = crypto.randomUUID().slice(0, 8);
    const first = await share(run);
    const again: { id: string }[] = [];
    try {
      for (const [one, two] of [
        [`new1.${run}`, `obi.${run}`],
        [`ada.${run}`, `new2.${run}`],
        [`obi.${run}`, `new3.${run}`],
      ] as const) {
        const repeat = await share(crypto.randomUUID().slice(0, 8), one, two);
        again.push(repeat);
        expect({ outcome: repeat.outcome, reference: repeat.reference }).toEqual({
          outcome: 'suppressed',
          // 0262 (P-0929) answers a fresh reference from the sequence; 0261 answered none.
          reference: expect.stringMatching(/^W-\d+$/),
        });
      }
      const [count] = await owner<{ submissions: number; consents: number }[]>`
        SELECT (SELECT count(*)::int FROM contact_submissions
                 WHERE id = ANY(${again.map((r) => r.id)}::uuid[])) AS submissions,
               (SELECT count(*)::int FROM story_consents
                 WHERE submission_id = ANY(${again.map((r) => r.id)}::uuid[])) AS consents`;
      expect({ ...count }).toEqual({ submissions: 0, consents: 0 });
      // Once neither link is pending (one declined, one confirmed), the addresses are free.
      expect(await act(first.token, 'withdraw')).toBe('withdrawn');
      expect(await act(first.token1, 'confirm')).toBe('confirmed');
      const later = await share(crypto.randomUUID().slice(0, 8), `ada.${run}`, `obi.${run}`);
      again.push(later);
      expect(later.outcome).toBe('submitted');
      // An expired link no longer holds its address either.
      await owner`UPDATE story_consents SET created_at = now() - interval '7 days 1 minute'
                   WHERE submission_id = ${later.id}::uuid`;
      const after = await share(crypto.randomUUID().slice(0, 8), `ada.${run}`, `obi.${run}`);
      again.push(after);
      expect(after.outcome).toBe('submitted');
    } finally {
      await cleanUp(first.id);
      for (const row of again) await cleanUp(row.id);
    }
  });

  test('confirm, then withdraw: confirmed once, the link then withdraws and dies', async () => {
    const story = await share(crypto.randomUUID().slice(0, 8));
    try {
      expect(await act(story.token, 'confirm')).toBe('confirmed');
      expect(await act(story.token, 'confirm')).toBe('not_found');
      expect(await consent(story.p2)).toMatchObject({ confirmed: true, token: true });
      expect(await act(story.token, 'withdraw')).toBe('withdrawn');
      expect(await consent(story.p2)).toEqual({
        confirmed: true,
        withdrawn: true,
        token: false,
        partner_no: 2,
      });
      expect(await act(story.token, 'withdraw')).toBe('not_found');
      expect(await act(story.token, 'confirm')).toBe('not_found');
    } finally {
      await cleanUp(story.id);
    }
  });

  test('withdraw first: a decline, no confirmation recorded', async () => {
    const story = await share(crypto.randomUUID().slice(0, 8));
    try {
      expect(await act(story.token, 'withdraw')).toBe('withdrawn');
      expect(await consent(story.p2)).toEqual({
        confirmed: false,
        withdrawn: true,
        token: false,
        partner_no: 2,
      });
      expect(await act(story.token, 'confirm')).toBe('not_found');
    } finally {
      await cleanUp(story.id);
    }
  });

  test('expiry: an unconfirmed link older than the configured days is expired and changes nothing; a confirmed one may still withdraw', async () => {
    const story = await share(crypto.randomUUID().slice(0, 8));
    const other = await share(crypto.randomUUID().slice(0, 8));
    try {
      // Just inside the 7 days: still good.
      await owner`UPDATE story_consents SET created_at = now() - interval '6 days 23 hours'
                   WHERE id = ${other.p2}::uuid`;
      expect(await act(other.token, 'confirm')).toBe('confirmed');
      await owner`UPDATE story_consents SET created_at = now() - interval '7 days 1 minute'
                   WHERE id IN (${story.p2}::uuid, ${other.p2}::uuid)`;
      expect(await act(story.token, 'confirm')).toBe('expired');
      expect(await act(story.token, 'withdraw')).toBe('expired');
      expect(await consent(story.p2)).toEqual({
        confirmed: false,
        withdrawn: false,
        token: true,
        partner_no: 2,
      });
      // DN-18: a partner who confirmed may withdraw at any time.
      expect(await act(other.token, 'withdraw')).toBe('withdrawn');
    } finally {
      await cleanUp(story.id);
      await cleanUp(other.id);
    }
  });

  test('story_partner_token: an unknown token is not_found; a bad action is refused (22023)', async () => {
    expect(await act(randomBytes(32).toString('base64url'), 'confirm')).toBe('not_found');
    const code = await owner`SELECT story_partner_token(${sha('x')}, 'publish')`
      .then(() => 'ok')
      .catch((error: { code?: string }) => error.code);
    expect(code).toBe('22023');
  });
});
