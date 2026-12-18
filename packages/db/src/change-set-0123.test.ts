import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0123_shared_spec_keys.sql and its roles.sql grant
// (MOD-04-DB-followup-shared-spec-keys, P-0463, TRX-306, GAP-MOD04-18 part 2) on a real database:
// shared_spec_keys() as the member API (app_api), its ACL and settings, the 0007 actor guard, the
// block and hide checks, and consent-gated keys only on a live match of the two, under both
// members' current consent, while the viewer's answer is older than the match. The
// catalogue rows are this run's own (owner); members and answers are written as the worker
// (BYPASSRLS); member statements are rolled back and everything is removed again.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);

type Tx = postgres.TransactionSql;
const made: string[] = [];

// Set keys take letters and underscores only; the `test_` prefix marks catalogue rows tests add.
const tag = randomUUID()
  .slice(0, 8)
  .replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!);
/** Consent-gated (faith), not shown on the profile, like the seeded faith set. */
const GATED = `test_${tag}_gated`;
/** No consent, shown on the profile. */
const PLAIN = `test_${tag}_plain`;
/** No consent, not shown on the profile. */
const UNSHOWN = `test_${tag}_unshown`;

class Rollback extends Error {}
/** One member API transaction with the member context set; always rolled back. */
const asMember = async <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await api
    .begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** The SQLSTATE a statement is refused with, or 'ok'. */
const refusal = async (run: () => PromiseLike<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

/** shared_spec_keys(viewer, target[, match]) as the viewer. */
const shared = (viewer: string, target: string, match?: string) =>
  asMember(viewer, async (tx) => {
    const [row] = await (match === undefined
      ? tx<{ keys: string[] }[]>`SELECT shared_spec_keys(${viewer}, ${target}) AS keys`
      : tx<{ keys: string[] }[]>`SELECT shared_spec_keys(${viewer}, ${target}, ${match}) AS keys`);
    return row!.keys;
  });

/** A match of the two members, made now: live, or ended by an unmatch; a full match or a maybe. */
const matchOf = async (p: string, q: string, live = true, kind: 'match' | 'maybe' = 'match') => {
  const [lo, hi] = p < q ? [p, q] : [q, p];
  const [row] = live
    ? await owner<{ id: string }[]>`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${lo}, ${hi}, ${kind}::match_kind_t, now() + interval '1 day') RETURNING id`
    : await owner<{ id: string }[]>`
        INSERT INTO matches (user_a, user_b, kind, status, intro_expires_at, ended_at, ended_reason)
        VALUES (${lo}, ${hi}, ${kind}::match_kind_t, 'unmatched', now() + interval '1 day', now(),
                'unmatch')
        RETURNING id`;
  return row!.id;
};

const newMember = async (name: string, hidden = false) => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status)
    VALUES (${`p0463-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
  made.push(row!.id);
  // Letters only: a run of digits in a nickname is refused as contact details.
  await worker`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, is_hidden)
    VALUES (${row!.id}, ${`Synth ${name} ${randomUUID()
      .replace(/[^a-f]/g, '')
      .slice(0, 10)}`}, DATE '1995-01-01', 'man', 'women', 'long_term', ${hidden})`;
  return row!.id;
};

const answer = async (user: string, setKey: string, key: string) => {
  await worker`
    INSERT INTO profile_answers (user_id, option_id, set_key)
    SELECT ${user}, id, set_key FROM options WHERE set_key = ${setKey} AND key = ${key}`;
};

// Each consent record is a second later than the one before, so "latest" never ties.
let tick = 0;
const consent = async (user: string, action: 'granted' | 'withdrawn') => {
  tick += 1;
  await worker`
    INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
    VALUES (${user}, 'faith', ${action}::consent_action_t, '1.0', 'P0463',
            now() + make_interval(secs => ${tick}::int))`;
};

/** The member's answer in a set rewritten as a changed save does it: delete, then insert. */
const reanswer = async (user: string, setKey: string, key: string) => {
  await worker`DELETE FROM profile_answers WHERE user_id = ${user} AND set_key = ${setKey}`;
  await answer(user, setKey, key);
};

/** Every member answers the same: shared, gated, unshown and prefer-not-to-say keys. */
const answerAll = async (user: string) => {
  await answer(user, PLAIN, 'yes');
  await answer(user, PLAIN, 'pnts');
  await answer(user, GATED, 'christian');
  await answer(user, UNSHOWN, 'kind');
};

let a: string; // the viewer; faith consent granted
let b: string; // shown, faith consent granted
let d: string; // shown, never consented
let h: string; // hidden profile
let k: string; // has blocked a
let x: string; // blocked by a
let sus: string; // suspended account
let ab: string; // the live match of a and b, made after their answers
let ad: string; // the live match of a and d

beforeAll(async () => {
  if (!ready) return;
  await owner`
    INSERT INTO option_sets (key, label_key, needs_consent, show_on_profile)
    VALUES (${GATED}, 'test.gated', 'faith', false), (${PLAIN}, 'test.plain', NULL, true),
           (${UNSHOWN}, 'test.unshown', NULL, false)`;
  await owner`
    INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
    VALUES (${GATED}, 'christian', 'test.christian', 1, false),
           (${GATED}, 'muslim', 'test.muslim', 2, false),
           (${PLAIN}, 'no', 'test.no', 1, false), (${PLAIN}, 'yes', 'test.yes', 2, false),
           (${PLAIN}, 'pnts', 'test.pnts', 9, true), (${UNSHOWN}, 'kind', 'test.kind', 1, false)`;
  [a, b, d, h, k, x, sus] = [
    await newMember('a'),
    await newMember('b'),
    await newMember('d'),
    await newMember('h', true),
    await newMember('k'),
    await newMember('x'),
    await newMember('s'),
  ];
  for (const user of [a, b, d, h, k, x, sus]) await answerAll(user);
  // a also holds "no", which nobody else does: an answer of only one side is never shared.
  await answer(a, PLAIN, 'no');
  for (const user of [a, b, h, k, x, sus]) await consent(user, 'granted');
  await worker`UPDATE users SET status = 'suspended' WHERE id = ${sus}`;
  await worker`
    INSERT INTO blocks (blocker_id, blocked_id, surface)
    VALUES (${k}, ${a}, 'spec_profile'), (${a}, ${x}, 'spec_profile')`;
  ab = await matchOf(a, b);
  ad = await matchOf(a, d);
}, 120_000);

afterAll(async () => {
  if (ready && made.length > 0) {
    // Consent records are append-only: the onboarding purge pseudonymises them and removes the
    // user (migration 0022), so the members go back to onboarding first.
    await owner`DELETE FROM matches WHERE user_a = ANY(${made}) OR user_b = ANY(${made})`;
    await worker`UPDATE users SET status = 'onboarding' WHERE id = ANY(${made})`;
    for (const id of made) await worker`SELECT purge_onboarding_user(${id})`;
  }
  if (ready) await owner`DELETE FROM option_sets WHERE key IN (${GATED}, ${PLAIN}, ${UNSHOWN})`;
  await Promise.all([api.end(), worker.end(), owner.end()]);
}, 120_000);

describe.skipIf(!ready)('0123 · shared_spec_keys()', () => {
  test('one definer with a pinned search_path, returning text[], executable by app_api only', async () => {
    const found = await owner<
      {
        args: string;
        definer: boolean;
        config: string[];
        result: string;
        grantees: string[];
        publicRole: boolean;
      }[]
    >`
      SELECT pg_get_function_identity_arguments(p.oid) AS args,
             p.prosecdef AS definer, p.proconfig AS config,
             pg_get_function_result(p.oid) AS result,
             ARRAY(SELECT r.rolname::text FROM aclexplode(p.proacl) e JOIN pg_roles r ON r.oid = e.grantee
                    WHERE e.privilege_type = 'EXECUTE' AND r.rolname LIKE 'app\\_%'
                    ORDER BY r.rolname) AS grantees,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) e WHERE e.grantee = 0) AS "publicRole"
        FROM pg_proc p
       WHERE p.proname = 'shared_spec_keys' AND p.pronamespace = 'public'::regnamespace`;
    // One function only: the two-argument draft is gone, so no overload sits beside it.
    expect([...found]).toEqual([
      {
        args: 'p_viewer uuid, p_target uuid, p_match uuid',
        definer: true,
        config: ['search_path=public, pg_temp'],
        result: 'text[]',
        grantees: ['app_api'],
        publicRole: false,
      },
    ]);
  });

  test('another member’s keys and a call with no member context are refused', async () => {
    const mismatch = await asMember(b, (tx) =>
      refusal(() => tx`SELECT shared_spec_keys(${a}, ${b}) AS keys`),
    );
    const onTheirMatch = await asMember(b, (tx) =>
      refusal(() => tx`SELECT shared_spec_keys(${a}, ${b}, ${ab}) AS keys`),
    );
    const noContext = await refusal(() => api`SELECT shared_spec_keys(${a}, ${b}, ${ab}) AS keys`);
    expect({ mismatch, onTheirMatch, noContext }).toEqual({
      mismatch: '42501',
      onTheirMatch: '42501',
      noContext: '42501',
    });
  });

  test('a shown set: the keys both hold, never prefer-not-to-say, as the direct read sees them', async () => {
    const direct = await asMember(a, async (tx) =>
      (
        await tx<{ key: string }[]>`
          SELECT mine.set_key || ':' || o.key AS key
            FROM profile_answers mine
            JOIN profile_answers theirs ON theirs.option_id = mine.option_id
            JOIN options o ON o.id = mine.option_id
           WHERE mine.user_id = ${a} AND theirs.user_id = ${b} AND NOT o.is_prefer_not_to_say
           ORDER BY mine.set_key, o.sort, o.key`
      ).map((row) => row.key),
    );
    // The direct read (the readers before 0123) sees only the shown set without consent.
    expect(direct).toEqual([`${PLAIN}:yes`]);
    // d never consented: the same keys as the direct read, the unshown set left out as well.
    expect(await shared(a, d)).toEqual(direct);
    // Without a match a consent-gated key is never shared, even under both consents (the spec
    // profile and the likes list); the plain keys are the same with or without the match.
    expect({ noMatch: await shared(a, b), bNoMatch: await shared(b, a) }).toEqual({
      noMatch: direct,
      bNoMatch: direct,
    });
  });

  test('on their live match, a consent-gated key is shared only while both members consent now', async () => {
    expect(await shared(a, b, ab)).toEqual([`${GATED}:christian`, `${PLAIN}:yes`]);
    // And from b's side.
    expect(await shared(b, a, ab)).toEqual([`${GATED}:christian`, `${PLAIN}:yes`]);
    // The target withdraws: gone; granted again: back.
    await consent(b, 'withdrawn');
    const targetWithdrew = await shared(a, b, ab);
    await consent(b, 'granted');
    const targetBack = await shared(a, b, ab);
    // The viewer withdraws: gone for the viewer, and for the other side too.
    await consent(a, 'withdrawn');
    const viewerWithdrew = await shared(a, b, ab);
    const otherSide = await shared(b, a, ab);
    await consent(a, 'granted');
    expect({ targetWithdrew, targetBack, viewerWithdrew, otherSide }).toEqual({
      targetWithdrew: [`${PLAIN}:yes`],
      targetBack: [`${GATED}:christian`, `${PLAIN}:yes`],
      viewerWithdrew: [`${PLAIN}:yes`],
      otherSide: [`${PLAIN}:yes`],
    });
  });

  test('a shared gated key reaches only the two consenting members, never a third party, and goes on withdrawal', async () => {
    const admin = connect(urls.admin);
    try {
      // The two consenting members each see it.
      const pair = { aSeesB: await shared(a, b, ab), bSeesA: await shared(b, a, ab) };
      // d holds the same faith answer but never consented: no gated key toward either of them,
      // not even on d's own live match with a, nor by naming the pair's match.
      const thirdParty = { dSeesA: await shared(d, a, ad), dSeesB: await shared(d, b, ab) };
      // d asking for the pair's keys is refused, and so is the admin API (no grant).
      const pairAsD = await asMember(d, (tx) =>
        refusal(() => tx`SELECT shared_spec_keys(${a}, ${b}, ${ab}) AS keys`),
      );
      const asAdmin = await refusal(
        () => admin`SELECT shared_spec_keys(${a}, ${b}, ${ab}) AS keys`,
      );
      // Either one withdraws: the next read no longer has it, for both sides.
      await consent(a, 'withdrawn');
      const afterWithdrawal = { aSeesB: await shared(a, b, ab), bSeesA: await shared(b, a, ab) };
      await consent(a, 'granted');
      expect({ pair, thirdParty, pairAsD, asAdmin, afterWithdrawal }).toEqual({
        pair: {
          aSeesB: [`${GATED}:christian`, `${PLAIN}:yes`],
          bSeesA: [`${GATED}:christian`, `${PLAIN}:yes`],
        },
        thirdParty: { dSeesA: [`${PLAIN}:yes`], dSeesB: [`${PLAIN}:yes`] },
        pairAsD: '42501',
        asAdmin: '42501',
        afterWithdrawal: { aSeesB: [`${PLAIN}:yes`], bSeesA: [`${PLAIN}:yes`] },
      });
    } finally {
      await admin.end();
    }
  });

  test('a match of another pair, an ended match or an unknown id shares no gated key', async () => {
    const ended = await matchOf(a, b, false);
    expect({
      otherPair: await shared(a, b, ad),
      ended: await shared(a, b, ended),
      unknown: await shared(a, b, randomUUID()),
      live: await shared(a, b, ab),
    }).toEqual({
      otherPair: [`${PLAIN}:yes`],
      ended: [`${PLAIN}:yes`],
      unknown: [`${PLAIN}:yes`],
      live: [`${GATED}:christian`, `${PLAIN}:yes`],
    });
  });

  test('a live maybe between a consenting pair shares plain keys only; a full match shares the gated key', async () => {
    const v = await newMember('v');
    const t = await newMember('t');
    for (const user of [v, t]) {
      await answerAll(user);
      await consent(user, 'granted');
    }
    const maybe = await matchOf(v, t, true, 'maybe');
    const onMaybe = { viewer: await shared(v, t, maybe), target: await shared(t, v, maybe) };
    // The same pair, the maybe ended and a full match made: the gated key is shared.
    await owner`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch'
       WHERE id = ${maybe}`;
    const full = await matchOf(v, t);
    expect({ onMaybe, onMatch: await shared(v, t, full) }).toEqual({
      onMaybe: { viewer: [`${PLAIN}:yes`], target: [`${PLAIN}:yes`] },
      onMatch: [`${GATED}:christian`, `${PLAIN}:yes`],
    });
  });

  test('the viewer changes their answer after the match: the key goes for good, even when changed back', async () => {
    const v = await newMember('v');
    const t = await newMember('t');
    for (const user of [v, t]) {
      await answerAll(user);
      await consent(user, 'granted');
    }
    const m = await matchOf(v, t);
    const before = await shared(v, t, m);
    await reanswer(v, GATED, 'muslim');
    const changed = await shared(v, t, m);
    await reanswer(v, GATED, 'christian');
    const changedBack = await shared(v, t, m);
    // The target's answer predates the match, so the target still sees the key.
    const targetSees = await shared(t, v, m);
    // A new match after the change shares it again: the rule is per match.
    await owner`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch'
       WHERE id = ${m}`;
    const rematch = await matchOf(v, t);
    expect({
      before,
      changed,
      changedBack,
      targetSees,
      rematched: await shared(v, t, rematch),
    }).toEqual({
      before: [`${GATED}:christian`, `${PLAIN}:yes`],
      changed: [`${PLAIN}:yes`],
      changedBack: [`${PLAIN}:yes`],
      targetSees: [`${GATED}:christian`, `${PLAIN}:yes`],
      rematched: [`${GATED}:christian`, `${PLAIN}:yes`],
    });
  });

  test('the target changing their own answer does not enter the viewer’s rule', async () => {
    const v = await newMember('v');
    const t = await newMember('t');
    for (const user of [v, t]) {
      await answerAll(user);
      await consent(user, 'granted');
    }
    const m = await matchOf(v, t);
    await reanswer(t, GATED, 'christian');
    expect({ viewer: await shared(v, t, m), target: await shared(t, v, m) }).toEqual({
      viewer: [`${GATED}:christian`, `${PLAIN}:yes`],
      target: [`${PLAIN}:yes`],
    });
  });

  test('a blocked pair either way, a hidden or suspended target and the viewer get nothing', async () => {
    expect({
      blockedByThem: await shared(a, k),
      theyBlockedMe: await shared(k, a),
      blockedByMe: await shared(a, x),
      hidden: await shared(a, h),
      suspended: await shared(a, sus),
      self: await shared(a, a),
      unknown: await shared(a, randomUUID()),
    }).toEqual({
      blockedByThem: [],
      theyBlockedMe: [],
      blockedByMe: [],
      hidden: [],
      suspended: [],
      self: [],
      unknown: [],
    });
  });

  test('a lifted block shares the keys again', async () => {
    await worker`
      UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list'
       WHERE blocker_id = ${a} AND blocked_id = ${x}`;
    expect(await shared(a, x)).toEqual([`${PLAIN}:yes`]);
  });
});
