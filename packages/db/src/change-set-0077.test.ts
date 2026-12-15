import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { dealBreakerCount, dealbreakerMatchCountSql } from './dealbreakers';
import { withMemberTx } from './transactions';
import { sql as dsql } from 'drizzle-orm';
import { databaseReady } from './test-env';

// Proves migration 0077_profile_and_verification_access.sql and its roles.sql grants
// (MOD-04-06-DB-followup-access-hardening, P-0461, TRX-252) on a real database: member-scoped
// policies on the MOD-04 profile-detail tables and the MOD-06 verification tables as the member
// API (app_api), the cross-member reads of what other members are shown, the member column
// grants and bounds triggers, and dealbreaker_match_count() with its caller check. Fixtures are
// written as the worker (BYPASSRLS); every row is synthetic, member statements are rolled back
// and the members are removed again.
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

/**
 * As app_api in a rolled-back owner transaction that first runs `setup` (a wider grant, a changed
 * catalogue row): shows a policy clause holds on its own, behind a grant or data that also covers it.
 */
const asMemberAfter = async <T>(setup: string, memberId: string, run: (tx: Tx) => Promise<T>) => {
  let value: T | undefined;
  await owner
    .begin(async (tx) => {
      await tx.unsafe(setup);
      await tx`SET LOCAL ROLE app_api`;
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** 'ok', or the SQLSTATE the statement was refused with; in a savepoint, so the tx goes on. */
const attempt = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

/** The row count of a statement (a SELECT, or a write with RETURNING). */
const rows = async (query: PromiseLike<readonly unknown[]>) => (await query).length;

interface Seeded {
  photo: string;
  quarantined: string;
  voice: string;
  /** Media that another member never reads: hidden, unprocessed, deleted or not approved. */
  notShown: string[];
  approvedPrompt: string;
  pendingPrompt: string;
  application: string;
}

const newMember = async (name: string, hidden = false) => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status)
    VALUES (${`p0461-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
  made.push(row!.id);
  // Letters only: a run of digits in a nickname is refused as contact details (ck_profiles_nickname_contact).
  await worker`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, is_hidden)
    VALUES (${row!.id}, ${`Synth ${name} ${randomUUID()
      .replace(/[^a-f]/g, '')
      .slice(0, 10)}`}, DATE '1995-01-01', 'man', 'women',
            'long_term', ${hidden})`;
  return row!.id;
};

const newMedia = async (user: string, kind: string, status: string, moderation: string) => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status,
                              face_match, moderation_status)
    VALUES (${user}, ${kind}::media_kind_t, ${`u/${user}/${randomUUID()}`},
            ${kind === 'photo' ? 'image/jpeg' : 'audio/mp4'}, 10,
            ${kind === 'photo' ? null : 5000}, ${status}::media_status_t,
            ${kind === 'photo' && status === 'active' ? 'match' : 'pending'}::face_match_t,
            ${moderation}::moderation_status_t)
    RETURNING id`;
  return row!.id;
};

const answer = async (user: string, setKey: string, key: string) => {
  await worker`
    INSERT INTO profile_answers (user_id, option_id, set_key)
    SELECT ${user}, id, set_key FROM options WHERE set_key = ${setKey} AND key = ${key}`;
};

const consent = async (user: string, kind: string, action: string) => {
  await worker`
    INSERT INTO consent_records (user_id, kind, action, version, screen_code)
    VALUES (${user}, ${kind}::consent_kind_t, ${action}::consent_action_t, '1.0', 'P0461')`;
};

/** Every MOD-04 and MOD-06 row kind for one member, as the worker writes them. */
const seed = async (user: string): Promise<Seeded> => {
  const photo = await newMedia(user, 'photo', 'active', 'approved');
  const hiddenPhoto = await newMedia(user, 'photo', 'active', 'approved');
  const processing = await newMedia(user, 'photo', 'processing', 'approved');
  const deletedPhoto = await newMedia(user, 'photo', 'active', 'approved');
  await worker`UPDATE media_assets SET deleted_at = now() WHERE id = ${deletedPhoto}`;
  const quarantined = await newMedia(user, 'photo', 'quarantine', 'pending');
  const voice = await newMedia(user, 'voice_prompt', 'active', 'approved');
  const voiceFlagged = await newMedia(user, 'voice_prompt', 'active', 'flagged');
  const voicePending = await newMedia(user, 'voice_prompt', 'active', 'approved');
  const voiceRemoved = await newMedia(user, 'voice_prompt', 'active', 'approved');
  await worker`
    INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason)
    VALUES (${user}, ${photo}, 'photo', 1, true, NULL), (${user}, ${hiddenPhoto}, 'photo', 2, false, 'member'),
           (${user}, ${processing}, 'photo', 3, false, NULL), (${user}, ${deletedPhoto}, 'photo', 4, false, NULL)`;
  // Live: an approved answer on flagged media, a pending one, an approved one; and an approved
  // answer the member removed.
  const prompts = await worker<{ id: string; position: number }[]>`
    INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms,
                                moderation_status, removed_at, removed_by_kind)
    VALUES (${user}, (SELECT min(id) FROM prompts), 1, 'voice', ${voiceFlagged}, 5000, 'approved', NULL, NULL),
           (${user}, (SELECT min(id) + 1 FROM prompts), 2, 'voice', ${voicePending}, 5000, 'pending', NULL, NULL),
           (${user}, (SELECT min(id) + 2 FROM prompts), 3, 'voice', ${voice}, 5000, 'approved', NULL, NULL),
           (${user}, (SELECT min(id) + 3 FROM prompts), 1, 'voice', ${voiceRemoved}, 5000, 'approved', now(), 'member')
    RETURNING id, position, removed_at IS NULL AS live`;
  await worker`INSERT INTO profile_vibes (user_id, vibe_tag_id) VALUES (${user}, (SELECT min(id) FROM vibe_tags))`;
  await worker`INSERT INTO profile_languages (user_id, language_code) VALUES (${user}, 'en')`;
  await worker`INSERT INTO partner_preferences (user_id) VALUES (${user})`;
  await worker`
    INSERT INTO nickname_history (user_id, nickname, used_from, used_to, held_until)
    VALUES (${user}, ${`held-${user}`}, now() - interval '9 days', now() - interval '1 day', now() + interval '80 days'),
           (${user}, ${`lapsed-${user}`}, now() - interval '200 days', now() - interval '100 days', now() - interval '10 days')`;
  const [application] = await worker<{ id: string }[]>`
    INSERT INTO badge_applications (user_id, trigger_surface) VALUES (${user}, 'banner') RETURNING id`;
  await worker`
    INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no)
    VALUES (${user}, 'test', ${`p0461-${randomUUID()}`}, 1)`;
  await worker`
    INSERT INTO verification_records (user_id, kind, vendor, result, badge_application_id)
    VALUES (${user}, 'phone', 'otp', 'pass', ${application!.id})`;
  const live = prompts as unknown as { id: string; position: number; live: boolean }[];
  return {
    photo,
    quarantined,
    voice,
    notShown: [
      hiddenPhoto,
      processing,
      deletedPhoto,
      quarantined,
      voiceFlagged,
      voicePending,
      voiceRemoved,
    ],
    approvedPrompt: live.find((p) => p.position === 1 && p.live)!.id,
    pendingPrompt: live.find((p) => p.position === 2)!.id,
    application: application!.id,
  };
};

const template = async (user: string, retained: boolean) => {
  await worker`
    INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint, retained_for_ban)
    VALUES (${user}, 'test', '\\x00'::bytea, decode(repeat('ab', 32), 'hex'), ${retained})`;
};

/** A succeeded Black Badge purchase of `user`, as the sandbox payment writes one. */
const purchase = async (user: string) => {
  const key = `p0461:${randomUUID()}`;
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                              idempotency_key, kind, status, amount_usd_cents, payment_method, environment)
    SELECT ${user}, pr.product_id, pr.id, pr.provider, ${key}, ${key}, 'purchase', 'succeeded',
           pr.amount_usd_cents, 'store', 'sandbox'
      FROM prices pr JOIN products p ON p.id = pr.product_id
     WHERE p.code = 'black_badge' AND pr.provider = 'app_store'
     ORDER BY pr.version DESC LIMIT 1
    RETURNING id`;
  return row!.id;
};

let a: string; // the acting member
let b: string; // another member a may see
let e: string; // shown; its faith consent was withdrawn
let g: string; // shown; a different drink answer
let h: string; // hidden profile
let k: string; // has blocked a
let r: string; // holds a template retained for a ban
let sus: string; // suspended account, profile not hidden
let crossOwner: string[]; // g's media on e's slot and e's prompt answer
let own: Seeded;
let theirs: Seeded;
let member: Database;

beforeAll(async () => {
  if (!ready) return;
  [a, b, e, g, h, k, r, sus] = [
    await newMember('a'),
    await newMember('b'),
    await newMember('e'),
    await newMember('g'),
    await newMember('h', true),
    await newMember('k'),
    await newMember('r'),
    await newMember('s'),
  ];
  own = await seed(a);
  theirs = await seed(b);
  await seed(h);
  await seed(k);
  await seed(sus);
  await worker`UPDATE users SET status = 'suspended' WHERE id = ${sus}`;
  // A set shown nowhere on the profile (traits), answered by b.
  await answer(b, 'traits', 'kind');
  // g's media, pointed at by e's slot and e's answer: a slot or answer shows only its owner's media.
  const gPhoto = await newMedia(g, 'photo', 'active', 'approved');
  const gVoice = await newMedia(g, 'voice_prompt', 'active', 'approved');
  await worker`INSERT INTO profile_media (user_id, media_id, kind, position) VALUES (${e}, ${gPhoto}, 'photo', 1)`;
  await worker`
    INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms, moderation_status)
    VALUES (${e}, (SELECT min(id) FROM prompts), 1, 'voice', ${gVoice}, 5000, 'approved')`;
  crossOwner = [gPhoto, gVoice];
  await worker`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${k}, ${a}, 'spec_profile')`;
  await template(a, false);
  await template(b, false);
  await template(r, true);
  // Deal-breakers of a: drink (doesnt_drink) and faith (christian), both with their options.
  await worker`
    INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker)
    VALUES (${a}, 'drink', true), (${a}, 'faith', true), (${a}, 'smoke', true), (${a}, 'kids', false)`;
  // smoke has no option saved, so it is not applied (as the pool count's join leaves it out).
  await worker`
    INSERT INTO partner_preference_options (user_id, option_id, set_key)
    SELECT ${a}, id, set_key FROM options
     WHERE (set_key = 'drink' AND key = 'doesnt_drink') OR (set_key = 'faith' AND key = 'christian')
        OR (set_key = 'kids' AND key = 'has_children')`;
  // kids is saved with an option but is not a deal-breaker, so nobody's kids answer is required.
  for (const user of [b, e, h, k, sus]) {
    await answer(user, 'drink', 'doesnt_drink');
    await answer(user, 'faith', 'christian');
    await consent(user, 'faith', 'granted');
  }
  await consent(e, 'faith', 'withdrawn');
  await answer(g, 'drink', 'sober_curious');
  await answer(g, 'faith', 'christian');
  await consent(g, 'faith', 'granted');
  member = createDatabase({ url: urls.api ?? '', surface: 'member', appEnv: 'local', max: 1 });
}, 120_000);

afterAll(async () => {
  if (ready && made.length > 0) {
    // Consent records are append-only: the onboarding purge pseudonymises them and removes the
    // user (migration 0022), so the members go back to onboarding first.
    await worker`DELETE FROM transactions WHERE user_id = ANY(${made})`;
    await worker`UPDATE users SET status = 'onboarding' WHERE id = ANY(${made})`;
    for (const id of made) await worker`SELECT purge_onboarding_user(${id})`;
  }
  await Promise.all([api.end(), worker.end(), owner.end(), member?.close()]);
}, 120_000);

describe.skipIf(!ready)('0077 · each clause of the shown reads and member writes', () => {
  test('a block either way hides every shown read', async () => {
    const shown = (tx: Tx, owner: string) =>
      tx<{ n: number }[]>`
        SELECT (SELECT count(*)::int FROM profile_answers WHERE user_id = ${owner})
             + (SELECT count(*)::int FROM profile_vibes WHERE user_id = ${owner})
             + (SELECT count(*)::int FROM profile_media WHERE user_id = ${owner})
             + (SELECT count(*)::int FROM prompt_answers WHERE user_id = ${owner})
             + (SELECT count(*)::int FROM media_assets WHERE user_id = ${owner}) AS n`.then(
        (r) => r[0]!.n,
      );
    const before = await asMember(a, (tx) => shown(tx, b));
    expect(before).toBeGreaterThan(0);
    for (const [blocker, blocked] of [
      [a, b],
      [b, a],
    ] as const) {
      await worker`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}, ${blocked}, 'spec_profile')`;
      try {
        expect(await asMember(a, (tx) => shown(tx, b))).toBe(0);
      } finally {
        await worker`DELETE FROM blocks WHERE blocker_id = ${blocker} AND blocked_id = ${blocked}`;
      }
    }
  });

  test('a consent-gated set stays unread across members even when shown on the profile', async () => {
    const faith = (tx: Tx) =>
      rows(tx`SELECT 1 FROM profile_answers WHERE user_id = ${b} AND set_key = 'faith'`);
    const gated = await asMemberAfter(
      "UPDATE option_sets SET show_on_profile = true WHERE key = 'faith'",
      a,
      faith,
    );
    const ungated = await asMemberAfter(
      "UPDATE option_sets SET show_on_profile = true, needs_consent = NULL WHERE key = 'faith'",
      a,
      faith,
    );
    expect({ gated, ungated }).toEqual({ gated: 0, ungated: 1 });
  });

  test('an application starts as a draft, behind a status grant too', async () => {
    const seen = await asMemberAfter(
      'GRANT INSERT (status) ON badge_applications TO app_api',
      a,
      (tx) =>
        attempt(
          tx,
          (i) => i`
          INSERT INTO badge_applications (user_id, trigger_surface, status)
          VALUES (${a}, 'banner', 'submitted')`,
        ),
    );
    expect(seen).toBe('42501');
  });
});

describe.skipIf(!ready)('0077 · no member context reads nothing', () => {
  test('the member API without app.user_id sees no row of any of the twelve tables', async () => {
    const tables = [
      'profile_answers',
      'media_assets',
      'profile_media',
      'prompt_answers',
      'partner_preferences',
      'profile_languages',
      'profile_vibes',
      'nickname_history',
      'badge_applications',
      'liveness_sessions',
      'verification_records',
    ];
    const seen: Record<string, number> = {};
    for (const table of tables) {
      const [row] = await api<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ${api(table)} WHERE user_id = ANY(${[a, b]})`;
      seen[table] = row!.n;
    }
    const [face] = await api<{ n: number }[]>`
      SELECT count(*)::int AS n FROM face_templates WHERE user_id = ANY(${[a, b]})`;
    seen.face_templates = face!.n;
    expect(Object.values(seen).every((n) => n === 0)).toBe(true);
  });
});

describe.skipIf(!ready)('0077 · profile_answers', () => {
  test('own answers read in full; another shown member only in sets shown without consent', async () => {
    const seen = await asMember(a, async (tx) => ({
      own: await rows(tx`SELECT 1 FROM profile_answers WHERE user_id = ${a}`),
      otherDrink: await rows(
        tx`SELECT 1 FROM profile_answers WHERE user_id = ${b} AND set_key = 'drink'`,
      ),
      otherFaith: await rows(
        tx`SELECT 1 FROM profile_answers WHERE user_id = ${b} AND set_key = 'faith'`,
      ),
      otherNotOnProfile: await rows(
        tx`SELECT 1 FROM profile_answers WHERE user_id = ${b} AND set_key = 'traits'`,
      ),
      suspended: await rows(tx`SELECT 1 FROM profile_answers WHERE user_id = ${sus}`),
      hidden: await rows(tx`SELECT 1 FROM profile_answers WHERE user_id = ${h}`),
      blocked: await rows(tx`SELECT 1 FROM profile_answers WHERE user_id = ${k}`),
    }));
    expect(seen).toEqual({
      own: 0,
      otherDrink: 1,
      otherFaith: 0,
      otherNotOnProfile: 0,
      suspended: 0,
      hidden: 0,
      blocked: 0,
    });
  });

  test('a member adds and removes only their own answers and never updates one', async () => {
    const seen = await asMember(a, async (tx) => ({
      addOwn: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        SELECT ${a}, id, set_key FROM options WHERE set_key = 'drink' AND key = 'doesnt_drink'`,
      ),
      addOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        SELECT ${b}, id, set_key FROM options WHERE set_key = 'smoke' AND key = 'non_smoker'`,
      ),
      removeOther: await rows(tx`DELETE FROM profile_answers WHERE user_id = ${b} RETURNING 1`),
      update: await attempt(
        tx,
        (i) => i`UPDATE profile_answers SET set_key = set_key WHERE user_id = ${a}`,
      ),
      removeOwn: await rows(tx`DELETE FROM profile_answers WHERE user_id = ${a} RETURNING 1`),
    }));
    expect(seen).toEqual({
      addOwn: 'ok',
      addOther: '42501',
      removeOther: 0,
      update: '42501',
      removeOwn: 1,
    });
  });
});

describe.skipIf(!ready)('0077 · media_assets', () => {
  test('own media in every state; another member only active approved media on a shown slot or prompt', async () => {
    const seen = await asMember(a, async (tx) => ({
      own: await rows(tx`SELECT 1 FROM media_assets WHERE user_id = ${a}`),
      otherShown: await rows(
        tx`SELECT 1 FROM media_assets WHERE id = ANY(${[theirs.photo, theirs.voice]})`,
      ),
      otherNotShown: await rows(tx`SELECT 1 FROM media_assets WHERE id = ANY(${theirs.notShown})`),
      onAnotherMembersRow: await rows(tx`SELECT 1 FROM media_assets WHERE id = ANY(${crossOwner})`),
      suspended: await rows(tx`SELECT 1 FROM media_assets WHERE user_id = ${sus}`),
      hiddenProfile: await rows(tx`SELECT 1 FROM media_assets WHERE user_id = ${h}`),
      blockedPair: await rows(tx`SELECT 1 FROM media_assets WHERE user_id = ${k}`),
    }));
    expect(seen).toEqual({
      own: 9,
      otherShown: 2,
      otherNotShown: 0,
      onAnotherMembersRow: 0,
      suspended: 0,
      hiddenProfile: 0,
      blockedPair: 0,
    });
  });

  test('an upload is the member’s own, under their own key, in quarantine', async () => {
    const id = randomUUID();
    const seen = await asMember(a, async (tx) => ({
      own: await attempt(
        tx,
        (i) => i`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes)
        VALUES (${id}, ${a}, 'photo', ${`u/${a}/${id}`}, 'image/jpeg', 10)`,
      ),
      otherKey: await attempt(
        tx,
        (i) => i`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes)
        VALUES (${randomUUID()}, ${a}, 'photo', ${`u/${b}/${randomUUID()}`}, 'image/jpeg', 10)`,
      ),
      otherOwner: await attempt(tx, (i) => {
        const other = randomUUID();
        return i`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes)
        VALUES (${other}, ${b}, 'photo', ${`u/${b}/${other}`}, 'image/jpeg', 10)`;
      }),
      activeAtOnce: await attempt(tx, (i) => {
        const other = randomUUID();
        return i`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status)
        VALUES (${other}, ${a}, 'voice_prompt', ${`u/${a}/${other}`}, 'audio/mp4', 10, 'active')`;
      }),
    }));
    expect(seen).toEqual({
      own: 'ok',
      otherKey: '42501',
      otherOwner: '42501',
      activeAtOnce: '42501',
    });
  });

  test('a member updates the upload columns of their own media; review columns are refused', async () => {
    const seen = await asMember(a, async (tx) => ({
      redeclare: await rows(tx`
        UPDATE media_assets SET mime_type = 'image/png', bytes = 11 WHERE id = ${own.quarantined} RETURNING 1`),
      other: await rows(
        tx`UPDATE media_assets SET bytes = 11 WHERE id = ${theirs.photo} RETURNING 1`,
      ),
      softDelete: await rows(tx`
        UPDATE media_assets SET deleted_at = now(), purge_after = now() WHERE id = ${own.photo} RETURNING 1`),
      owner: await attempt(
        tx,
        (i) => i`UPDATE media_assets SET user_id = ${b} WHERE id = ${own.photo}`,
      ),
      moderation: await attempt(
        tx,
        (i) =>
          i`UPDATE media_assets SET moderation_status = 'approved' WHERE id = ${own.quarantined}`,
      ),
      variants: await attempt(
        tx,
        (i) => i`UPDATE media_assets SET variants = '{}' WHERE id = ${own.photo}`,
      ),
      remove: await attempt(tx, (i) => i`DELETE FROM media_assets WHERE id = ${own.photo}`),
    }));
    expect(seen).toEqual({
      redeclare: 1,
      other: 0,
      softDelete: 1,
      owner: '42501',
      moderation: '42501',
      variants: '42501',
      remove: '42501',
    });
  });

  test('status moves only from quarantine to processing, face_match only to manual_review', async () => {
    const seen = await asMember(a, async (tx) => ({
      processing: await attempt(
        tx,
        (i) => i`UPDATE media_assets SET status = 'processing' WHERE id = ${own.quarantined}`,
      ),
      activate: await attempt(
        tx,
        (i) => i`UPDATE media_assets SET status = 'active' WHERE id = ${own.quarantined}`,
      ),
      hide: await attempt(
        tx,
        (i) => i`UPDATE media_assets SET status = 'hidden' WHERE id = ${own.photo}`,
      ),
      review: await attempt(
        tx,
        (i) =>
          i`UPDATE media_assets SET face_match = 'manual_review' WHERE id = ${own.quarantined}`,
      ),
      matched: await attempt(
        tx,
        (i) => i`UPDATE media_assets SET face_match = 'match' WHERE id = ${own.quarantined}`,
      ),
    }));
    expect(seen).toEqual({
      processing: 'ok',
      activate: '42501',
      hide: '42501',
      review: 'ok',
      matched: '42501',
    });
  });

  test('the worker is not bounded by the member triggers', async () => {
    let refused = '';
    await worker
      .begin(async (tx) => {
        await tx`UPDATE media_assets SET status = 'rejected', face_match = 'no_match' WHERE id = ${own.quarantined}`;
        throw new Rollback();
      })
      .catch((error: unknown) => {
        refused = error instanceof Rollback ? 'ok' : String((error as { code?: string }).code);
      });
    expect(refused).toBe('ok');
  });
});

describe.skipIf(!ready)('0077 · profile_media', () => {
  test('own slots; another shown member’s slots that are not hidden', async () => {
    const seen = await asMember(a, async (tx) => ({
      own: await rows(tx`SELECT 1 FROM profile_media WHERE user_id = ${a}`),
      other: await rows(tx`SELECT media_id FROM profile_media WHERE user_id = ${b}`),
      hiddenProfile: await rows(tx`SELECT 1 FROM profile_media WHERE user_id = ${h}`),
      blockedPair: await rows(tx`SELECT 1 FROM profile_media WHERE user_id = ${k}`),
    }));
    expect(seen).toEqual({ own: 4, other: 3, hiddenProfile: 0, blockedPair: 0 });
  });

  // Migration 0086 (TRX-259) took INSERT and DELETE on profile_media from app_api and dropped the
  // member insert and delete policies: the member writes slots only through its definer functions
  // (change-set-0086.test.ts), so every direct write is refused here.
  test('no direct slot insert, update or delete by the member, own or another’s', async () => {
    const seen = await asMember(a, async (tx) => ({
      ownMedia: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_media (user_id, media_id, kind, position) VALUES (${a}, ${own.quarantined}, 'photo', 5)`,
      ),
      otherMedia: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_media (user_id, media_id, kind, position) VALUES (${a}, ${theirs.quarantined}, 'photo', 6)`,
      ),
      otherSlot: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_media (user_id, media_id, kind, position) VALUES (${b}, ${theirs.quarantined}, 'photo', 7)`,
      ),
      otherShownMedia: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_media (user_id, media_id, kind, position) VALUES (${a}, ${theirs.photo}, 'photo', 8)`,
      ),
      ownMediaOnOtherSlot: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_media (user_id, media_id, kind, position) VALUES (${b}, ${own.quarantined}, 'photo', 9)`,
      ),
      update: await attempt(
        tx,
        (i) => i`UPDATE profile_media SET hidden_reason = NULL WHERE user_id = ${a}`,
      ),
      removeOther: await attempt(tx, (i) => i`DELETE FROM profile_media WHERE user_id = ${b}`),
      removeOwn: await attempt(tx, (i) => i`DELETE FROM profile_media WHERE user_id = ${a}`),
    }));
    expect(seen).toEqual({
      ownMedia: '42501',
      otherMedia: '42501',
      otherSlot: '42501',
      otherShownMedia: '42501',
      ownMediaOnOtherSlot: '42501',
      update: '42501',
      removeOther: '42501',
      removeOwn: '42501',
    });
  });
});

describe.skipIf(!ready)('0077 · prompt_answers', () => {
  test('own answers; another shown member’s approved live answers only', async () => {
    const seen = await asMember(a, async (tx) => ({
      own: await rows(tx`SELECT 1 FROM prompt_answers WHERE user_id = ${a}`),
      otherApproved: await rows(tx`SELECT 1 FROM prompt_answers WHERE user_id = ${b}`),
      otherPending: await rows(tx`SELECT 1 FROM prompt_answers WHERE id = ${theirs.pendingPrompt}`),
      hiddenProfile: await rows(tx`SELECT 1 FROM prompt_answers WHERE user_id = ${h}`),
    }));
    expect(seen).toEqual({ own: 4, otherApproved: 2, otherPending: 0, hiddenProfile: 0 });
  });

  test('an answer is the member’s own, points at their own media and starts pending', async () => {
    const seen = await asMember(a, async (tx) => {
      await tx`UPDATE prompt_answers SET removed_at = now(), removed_by_kind = 'member' WHERE user_id = ${a}`;
      return {
        own: await attempt(
          tx,
          (i) => i`
          INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer)
          VALUES (${a}, (SELECT min(id) FROM prompts), 1, 'text', 'Synthetic')`,
        ),
        otherVoice: await attempt(
          tx,
          (i) => i`
          INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms)
          VALUES (${a}, (SELECT min(id) + 1 FROM prompts), 2, 'voice', ${theirs.voice}, 5000)`,
        ),
        otherOwner: await attempt(
          tx,
          (i) => i`
          INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer)
          VALUES (${b}, (SELECT min(id) + 4 FROM prompts), 1, 'text', 'Synthetic')`,
        ),
        approvedAtOnce: await attempt(
          tx,
          (i) => i`
          INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, moderation_status)
          VALUES (${a}, (SELECT min(id) + 3 FROM prompts), 3, 'text', 'Synthetic', 'approved')`,
        ),
      };
    });
    expect(seen).toEqual({
      own: 'ok',
      otherVoice: '42501',
      otherOwner: '42501',
      approvedAtOnce: '42501',
    });
  });

  test('review columns move only back to their start; a review removal stays', async () => {
    await worker`
      UPDATE prompt_answers SET removed_at = now(), removed_by_kind = 'admin', removed_reason_code = 'test'
       WHERE id = ${own.pendingPrompt}`;
    try {
      const seen = await asMember(a, async (tx) => ({
        resetPending: await attempt(
          tx,
          (i) => i`
          UPDATE prompt_answers SET moderation_status = 'pending', moderation_labels = '{}', transcript = NULL
           WHERE id = ${own.approvedPrompt}`,
        ),
        approve: await attempt(
          tx,
          (i) =>
            i`UPDATE prompt_answers SET moderation_status = 'approved' WHERE id = ${own.approvedPrompt}`,
        ),
        labels: await attempt(
          tx,
          (i) =>
            i`UPDATE prompt_answers SET moderation_labels = '{"ok":1}' WHERE id = ${own.approvedPrompt}`,
        ),
        transcript: await attempt(
          tx,
          (i) =>
            i`UPDATE prompt_answers SET transcript = 'Synthetic' WHERE id = ${own.approvedPrompt}`,
        ),
        removeAsAdmin: await attempt(
          tx,
          (i) => i`
          UPDATE prompt_answers SET removed_at = now(), removed_by_kind = 'admin' WHERE id = ${own.approvedPrompt}`,
        ),
        removeAsMember: await rows(tx`
          UPDATE prompt_answers SET removed_at = now(), removed_by_kind = 'member', undo_until = now()
           WHERE id = ${own.approvedPrompt} RETURNING 1`),
        restoreReviewRemoval: await rows(tx`
          UPDATE prompt_answers SET removed_at = NULL, removed_by_kind = NULL
           WHERE id = ${own.pendingPrompt} RETURNING 1`),
        reasonCode: await attempt(
          tx,
          (i) =>
            i`UPDATE prompt_answers SET removed_reason_code = NULL WHERE id = ${own.approvedPrompt}`,
        ),
        other: await rows(tx`
          UPDATE prompt_answers SET undo_until = now() WHERE id = ${theirs.approvedPrompt} RETURNING 1`),
        voiceToOther: await attempt(
          tx,
          (i) => i`
          UPDATE prompt_answers SET media_id = ${theirs.voice} WHERE user_id = ${a} AND position = 3`,
        ),
        remove: await attempt(
          tx,
          (i) => i`DELETE FROM prompt_answers WHERE id = ${own.approvedPrompt}`,
        ),
      }));
      expect(seen).toEqual({
        resetPending: 'ok',
        approve: '42501',
        labels: '42501',
        transcript: '42501',
        removeAsAdmin: '42501',
        removeAsMember: 1,
        restoreReviewRemoval: 0,
        reasonCode: '42501',
        other: 0,
        voiceToOther: '42501',
        remove: '42501',
      });
    } finally {
      await worker`
        UPDATE prompt_answers SET removed_at = NULL, removed_by_kind = NULL, removed_reason_code = NULL
         WHERE id = ${own.pendingPrompt}`;
    }
  });
});

describe.skipIf(!ready)('0077 · prompt_answers content goes back to review', () => {
  test('changed content is pending with no labels', async () => {
    await worker`UPDATE prompt_answers SET moderation_labels = '{"x":1}' WHERE id = ${own.approvedPrompt}`;
    try {
      const seen = await asMember(a, async (tx) => ({
        keepApproved: await attempt(
          tx,
          (i) =>
            i`UPDATE prompt_answers SET voice_duration_ms = 6000 WHERE id = ${own.approvedPrompt}`,
        ),
        keepLabels: await attempt(
          tx,
          (i) => i`
          UPDATE prompt_answers SET voice_duration_ms = 6000, moderation_status = 'pending'
           WHERE id = ${own.approvedPrompt}`,
        ),
        backToReview: await attempt(
          tx,
          (i) => i`
          UPDATE prompt_answers SET voice_duration_ms = 6000, moderation_status = 'pending',
                 moderation_labels = '{}' WHERE id = ${own.approvedPrompt}`,
        ),
      }));
      expect(seen).toEqual({ keepApproved: '42501', keepLabels: '42501', backToReview: 'ok' });
    } finally {
      await worker`UPDATE prompt_answers SET moderation_labels = '{}' WHERE id = ${own.approvedPrompt}`;
    }
  });
});

describe.skipIf(!ready)('0077 · partner_preferences, profile_languages, profile_vibes', () => {
  test('preferences and languages are own rows only; vibes also of a shown member', async () => {
    const seen = await asMember(a, async (tx) => ({
      prefsOwn: await rows(tx`SELECT 1 FROM partner_preferences WHERE user_id = ${a}`),
      prefsOther: await rows(tx`SELECT 1 FROM partner_preferences WHERE user_id = ${b}`),
      languagesOwn: await rows(tx`SELECT 1 FROM profile_languages WHERE user_id = ${a}`),
      languagesOther: await rows(tx`SELECT 1 FROM profile_languages WHERE user_id = ${b}`),
      vibesOwn: await rows(tx`SELECT 1 FROM profile_vibes WHERE user_id = ${a}`),
      vibesOther: await rows(tx`SELECT 1 FROM profile_vibes WHERE user_id = ${b}`),
      vibesHidden: await rows(tx`SELECT 1 FROM profile_vibes WHERE user_id = ${h}`),
      vibesBlocked: await rows(tx`SELECT 1 FROM profile_vibes WHERE user_id = ${k}`),
      vibesSuspended: await rows(tx`SELECT 1 FROM profile_vibes WHERE user_id = ${sus}`),
    }));
    expect(seen).toEqual({
      prefsOwn: 1,
      prefsOther: 0,
      languagesOwn: 1,
      languagesOther: 0,
      vibesOwn: 1,
      vibesOther: 1,
      vibesHidden: 0,
      vibesBlocked: 0,
      vibesSuspended: 0,
    });
  });

  test('writes stay on the member’s own rows', async () => {
    const seen = await asMember(a, async (tx) => ({
      prefsUpsert: await attempt(
        tx,
        (i) => i`
        INSERT INTO partner_preferences (user_id, likes_sort) VALUES (${a}, 'near')
        ON CONFLICT (user_id) DO UPDATE SET likes_sort = EXCLUDED.likes_sort`,
      ),
      prefsOtherInsert: await attempt(
        tx,
        (i) => i`INSERT INTO partner_preferences (user_id) VALUES (${e}) ON CONFLICT DO NOTHING`,
      ),
      prefsOtherUpdate: await rows(tx`
        UPDATE partner_preferences SET age_min = 30 WHERE user_id = ${b} RETURNING 1`),
      prefsMoveOwn: await attempt(
        tx,
        (i) => i`UPDATE partner_preferences SET user_id = ${e} WHERE user_id = ${a}`,
      ),
      prefsDelete: await attempt(
        tx,
        (i) => i`DELETE FROM partner_preferences WHERE user_id = ${a}`,
      ),
      languagesOther: await attempt(
        tx,
        (i) => i`INSERT INTO profile_languages (user_id, language_code) VALUES (${b}, 'fr')`,
      ),
      languagesRemoveOther: await rows(
        tx`DELETE FROM profile_languages WHERE user_id = ${b} RETURNING 1`,
      ),
      languagesUpdate: await attempt(
        tx,
        (i) => i`UPDATE profile_languages SET position = 1 WHERE user_id = ${a}`,
      ),
      languagesReplaceOwn: await attempt(tx, async (i) => {
        await i`DELETE FROM profile_languages WHERE user_id = ${a}`;
        await i`INSERT INTO profile_languages (user_id, language_code, position) VALUES (${a}, 'fr', 0)`;
      }),
      vibesOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO profile_vibes (user_id, vibe_tag_id) VALUES (${b}, (SELECT min(id) + 1 FROM vibe_tags))`,
      ),
      vibesRemoveOther: await rows(tx`DELETE FROM profile_vibes WHERE user_id = ${b} RETURNING 1`),
      vibesUpdate: await attempt(
        tx,
        (i) => i`UPDATE profile_vibes SET position = 1 WHERE user_id = ${a}`,
      ),
      vibesReplaceOwn: await attempt(tx, async (i) => {
        await i`DELETE FROM profile_vibes WHERE user_id = ${a}`;
        await i`
          INSERT INTO profile_vibes (user_id, vibe_tag_id, source, position)
          VALUES (${a}, (SELECT min(id) + 1 FROM vibe_tags), 'user', 0)`;
      }),
    }));
    expect(seen).toEqual({
      prefsUpsert: 'ok',
      prefsOtherInsert: '42501',
      prefsOtherUpdate: 0,
      prefsMoveOwn: '42501',
      prefsDelete: '42501',
      languagesOther: '42501',
      languagesRemoveOther: 0,
      languagesUpdate: '42501',
      languagesReplaceOwn: 'ok',
      vibesOther: '42501',
      vibesRemoveOther: 0,
      vibesUpdate: '42501',
      vibesReplaceOwn: 'ok',
    });
  });
});

describe.skipIf(!ready)('0077 · nickname_history', () => {
  test('own history only; nickname_is_held() answers for another member’s held nicknames', async () => {
    const held = (tx: Tx, name: string) =>
      tx<{ held: boolean }[]>`SELECT nickname_is_held(${name}) AS held`.then((r) => r[0]!.held);
    const seen = await asMember(a, async (tx) => ({
      own: await rows(tx`SELECT 1 FROM nickname_history WHERE user_id = ${a}`),
      other: await rows(tx`SELECT 1 FROM nickname_history WHERE user_id = ${b}`),
      otherHeld: await held(tx, `held-${b}`),
      otherHeldCase: await held(tx, `HELD-${b}`.toUpperCase()),
      otherLapsed: await held(tx, `lapsed-${b}`),
      ownHeld: await held(tx, `held-${a}`),
      unused: await held(tx, `free-${randomUUID()}`),
    }));
    expect(seen).toEqual({
      own: 2,
      other: 0,
      otherHeld: true,
      otherHeldCase: true,
      otherLapsed: false,
      ownHeld: false,
      unused: false,
    });
    const noContext = await api`SELECT nickname_is_held(${`held-${b}`}) AS held`.catch(
      (error: { code?: string }) => error.code,
    );
    expect(noContext).toBe('42501');
    const [byWorker] = await worker<
      { held: boolean }[]
    >`SELECT nickname_is_held(${`held-${b}`}) AS held`;
    expect(byWorker?.held).toBe(true);
  });

  test('a member holds only their current nickname, and never edits history', async () => {
    const seen = await asMember(a, async (tx) => ({
      current: await attempt(
        tx,
        (i) => i`
        INSERT INTO nickname_history (user_id, nickname, used_from, held_until)
        SELECT user_id, nickname, created_at, now() + interval '90 days' FROM profiles WHERE user_id = ${a}`,
      ),
      another: await attempt(
        tx,
        (i) => i`
        INSERT INTO nickname_history (user_id, nickname, used_from, held_until)
        VALUES (${a}, 'Synthetic reserved', now(), now() + interval '90 days')`,
      ),
      asOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO nickname_history (user_id, nickname, used_from, held_until)
        SELECT ${b}::uuid, nickname, now(), now() + interval '90 days' FROM profiles WHERE user_id = ${a}`,
      ),
      update: await attempt(
        tx,
        (i) => i`UPDATE nickname_history SET held_until = now() WHERE user_id = ${a}`,
      ),
      remove: await attempt(tx, (i) => i`DELETE FROM nickname_history WHERE user_id = ${a}`),
    }));
    expect(seen).toEqual({
      current: 'ok',
      another: '42501',
      asOther: '42501',
      update: '42501',
      remove: '42501',
    });
  });
});

describe.skipIf(!ready)('0077 · face_templates', () => {
  test('app_api reads neither the template nor its fingerprint; the admin API reads the fingerprint', async () => {
    const can = async (role: string, column: string, privilege: string) => {
      const [row] = await owner<{ allowed: boolean }[]>`
        SELECT has_column_privilege(${role}, 'face_templates', ${column}, ${privilege}) AS allowed`;
      return row!.allowed;
    };
    expect({
      apiFingerprint: await can('app_api', 'dedupe_fingerprint', 'SELECT'),
      apiDeletedAt: await can('app_api', 'deleted_at', 'SELECT'),
      adminFingerprint: await can('app_admin_api', 'dedupe_fingerprint', 'SELECT'),
      apiUpdateDeletedAt: await can('app_api', 'deleted_at', 'UPDATE'),
      apiUpdateRetained: await can('app_api', 'retained_for_ban', 'UPDATE'),
    }).toEqual({
      apiFingerprint: false,
      apiDeletedAt: true,
      adminFingerprint: true,
      apiUpdateDeletedAt: true,
      apiUpdateRetained: false,
    });
  });

  test('a member reads and withdraws only their own template', async () => {
    const seen = await asMember(a, async (tx) => ({
      own: await rows(tx`SELECT created_at, deleted_at FROM face_templates WHERE user_id = ${a}`),
      other: await rows(tx`SELECT created_at FROM face_templates WHERE user_id = ${b}`),
      fingerprint: await attempt(
        tx,
        (i) => i`SELECT dedupe_fingerprint FROM face_templates WHERE user_id = ${a}`,
      ),
      withdrawOther: await rows(tx`
        UPDATE face_templates SET deleted_at = now() WHERE user_id = ${b} RETURNING user_id`),
      withdrawOwn: await rows(tx`
        UPDATE face_templates SET deleted_at = now() WHERE user_id = ${a} RETURNING user_id`),
      unretain: await attempt(
        tx,
        (i) => i`UPDATE face_templates SET retained_for_ban = false WHERE user_id = ${a}`,
      ),
      insert: await attempt(
        tx,
        (i) =>
          i`INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc) VALUES (${a}, 'x', '\\x00')`,
      ),
      remove: await attempt(tx, (i) => i`DELETE FROM face_templates WHERE user_id = ${a}`),
    }));
    expect(seen).toEqual({
      own: 1,
      other: 0,
      fingerprint: '42501',
      withdrawOther: 0,
      withdrawOwn: 1,
      unretain: '42501',
      insert: '42501',
      remove: '42501',
    });
  });

  test('a template retained for a ban is not withdrawn by its member', async () => {
    const seen = await asMember(r, async (tx) => ({
      reads: await rows(tx`SELECT user_id FROM face_templates WHERE user_id = ${r}`),
      withdraw: await rows(tx`
        UPDATE face_templates SET deleted_at = now() WHERE user_id = ${r} RETURNING user_id`),
    }));
    const [row] = await worker<{ deleted_at: Date | null }[]>`
      SELECT deleted_at FROM face_templates WHERE user_id = ${r}`;
    expect({ ...seen, stillHeld: row!.deleted_at === null }).toEqual({
      reads: 1,
      withdraw: 0,
      stillHeld: true,
    });
  });
});

describe.skipIf(!ready)('0077 · badge_applications', () => {
  test('a member reads their own applications only and starts only a draft', async () => {
    const paid = await purchase(a);
    await worker`
      UPDATE badge_applications SET status = 'withdrawn', submitted_at = now(), payment_transaction_id = ${paid}
       WHERE id = ${own.application}`;
    try {
      const seen = await asMember(a, async (tx) => ({
        own: await rows(tx`SELECT 1 FROM badge_applications WHERE user_id = ${a}`),
        other: await rows(tx`SELECT 1 FROM badge_applications WHERE user_id = ${b}`),
        start: await attempt(
          tx,
          (i) =>
            i`INSERT INTO badge_applications (user_id, trigger_surface) VALUES (${a}, 'banner')`,
        ),
        startOther: await attempt(
          tx,
          (i) =>
            i`INSERT INTO badge_applications (user_id, trigger_surface) VALUES (${e}, 'banner')`,
        ),
        startDecided: await attempt(
          tx,
          (i) => i`
          INSERT INTO badge_applications (user_id, status, submitted_at, decided_at, payment_transaction_id)
          VALUES (${a}, 'approved', now(), now(), ${randomUUID()})`,
        ),
      }));
      expect(seen).toEqual({
        own: 1,
        other: 0,
        start: 'ok',
        startOther: '42501',
        startDecided: '42501',
      });
    } finally {
      await worker`UPDATE badge_applications SET status = 'draft', submitted_at = NULL, payment_transaction_id = NULL WHERE id = ${own.application}`;
    }
  });

  test('reviewer and decision columns are never member-writable', async () => {
    const columns: Record<string, string> = {
      risk_score: '0.1',
      auto_decided: 'true',
      is_fraud: 'false',
      fix_step: 'phone',
      decision_reason: 'x',
      decision_reason_code: 'x',
      member_message_key: 'x',
      decision_note: 'x',
      decided_at: new Date().toISOString(),
      reminder_sent_at: new Date().toISOString(),
      refund_id: randomUUID(),
      trigger_surface: 'banner',
      user_id: b,
    };
    const seen = await asMember(a, async (tx) => {
      const out: Record<string, string> = {};
      for (const [column, value] of Object.entries(columns)) {
        out[column] = await attempt(
          tx,
          (i) =>
            i`UPDATE badge_applications SET ${i(column)} = ${value} WHERE id = ${own.application}`,
        );
      }
      return out;
    });
    expect(Object.entries(seen).filter(([, code]) => code !== '42501')).toEqual([]);
  });

  test('a draft records steps and is submitted only with the member’s own Black Badge purchase', async () => {
    const paid = await purchase(a);
    const othersPurchase = await purchase(b);
    const seen = await asMember(a, async (tx) => ({
      step: await rows(tx`
        UPDATE badge_applications SET steps_done = '{phone}', current_step = 'consent'
         WHERE id = ${own.application} RETURNING 1`),
      selfApprove: await attempt(
        tx,
        (i) => i`
        UPDATE badge_applications SET status = 'approved', submitted_at = now(), payment_transaction_id = ${paid}
         WHERE id = ${own.application}`,
      ),
      unpaid: await attempt(
        tx,
        (i) => i`
        UPDATE badge_applications SET status = 'submitted', submitted_at = now(),
               payment_transaction_id = ${randomUUID()} WHERE id = ${own.application}`,
      ),
      othersPayment: await attempt(
        tx,
        (i) => i`
        UPDATE badge_applications SET status = 'submitted', submitted_at = now(),
               payment_transaction_id = ${othersPurchase} WHERE id = ${own.application}`,
      ),
      other: await rows(tx`
        UPDATE badge_applications SET steps_done = '{phone}' WHERE id = ${theirs.application} RETURNING 1`),
      submit: await rows(tx`
        UPDATE badge_applications SET status = 'submitted', submitted_at = now(),
               payment_transaction_id = ${paid}, updated_at = now()
         WHERE id = ${own.application} RETURNING 1`),
      lockSubmitted: await rows(tx`
        SELECT id FROM badge_applications WHERE id = ${own.application} FOR UPDATE`),
      stepOnSubmitted: await rows(tx`
        UPDATE badge_applications SET current_step = 'pay' WHERE id = ${own.application} RETURNING 1`),
      backToDraft: await attempt(
        tx,
        (i) => i`UPDATE badge_applications SET status = 'draft' WHERE id = ${own.application}`,
      ),
      remove: await attempt(
        tx,
        (i) => i`DELETE FROM badge_applications WHERE id = ${own.application}`,
      ),
    }));
    expect(seen).toEqual({
      step: 1,
      selfApprove: '42501',
      unpaid: '42501',
      othersPayment: '42501',
      other: 0,
      submit: 1,
      lockSubmitted: 1,
      stepOnSubmitted: 1,
      backToDraft: '42501',
      remove: '42501',
    });
  });

  test('a needs-fix application goes back to submitted; one in review or decided does not move', async () => {
    const paid = await purchase(a);
    await worker`
      UPDATE badge_applications
         SET status = 'needs_fix', submitted_at = now(), payment_transaction_id = ${paid}, fix_step = 'about',
             decision_reason_code = 'test', member_message_key = 'test', decided_at = now()
       WHERE id = ${own.application}`;
    try {
      const seen = await asMember(a, async (tx) => ({
        resubmit: await rows(tx`
          UPDATE badge_applications SET status = 'submitted', current_step = 'pay'
           WHERE id = ${own.application} RETURNING 1`),
      }));
      expect(seen).toEqual({ resubmit: 1 });
      await worker`UPDATE badge_applications SET status = 'in_review' WHERE id = ${own.application}`;
      const inReview = await asMember(a, async (tx) => ({
        lock: await rows(
          tx`SELECT id FROM badge_applications WHERE id = ${own.application} FOR UPDATE`,
        ),
        resubmit: await attempt(
          tx,
          (i) =>
            i`UPDATE badge_applications SET status = 'submitted' WHERE id = ${own.application}`,
        ),
      }));
      await worker`
        UPDATE badge_applications SET status = 'approved', fix_step = NULL, decision_reason_code = NULL,
               member_message_key = NULL WHERE id = ${own.application}`;
      const decided = await asMember(a, async (tx) => ({
        step: await rows(tx`
          UPDATE badge_applications SET current_step = 'pay' WHERE id = ${own.application} RETURNING 1`),
      }));
      expect({ inReview, decided }).toEqual({
        inReview: { lock: 1, resubmit: '42501' },
        decided: { step: 0 },
      });
    } finally {
      await worker`
        UPDATE badge_applications
           SET status = 'draft', submitted_at = NULL, payment_transaction_id = NULL, fix_step = NULL,
               decision_reason_code = NULL, member_message_key = NULL, decided_at = NULL
         WHERE id = ${own.application}`;
    }
  });
});

describe.skipIf(!ready)('0077 · liveness_sessions and verification_records', () => {
  test('own sessions and records only; a session starts pending; results stay on own rows', async () => {
    const seen = await asMember(a, async (tx) => ({
      sessionsOwn: await rows(tx`SELECT 1 FROM liveness_sessions WHERE user_id = ${a}`),
      sessionsOther: await rows(tx`SELECT 1 FROM liveness_sessions WHERE user_id = ${b}`),
      recordsOwn: await rows(tx`SELECT 1 FROM verification_records WHERE user_id = ${a}`),
      recordsOther: await rows(tx`SELECT 1 FROM verification_records WHERE user_id = ${b}`),
      start: await attempt(
        tx,
        (i) => i`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no)
        VALUES (${a}, 'test', ${`p0461-${randomUUID()}`}, 2)`,
      ),
      startPassed: await attempt(
        tx,
        (i) => i`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status)
        VALUES (${a}, 'test', ${`p0461-${randomUUID()}`}, 3, 'pass')`,
      ),
      startOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no)
        VALUES (${b}, 'test', ${`p0461-${randomUUID()}`}, 2)`,
      ),
      // Since migration 0088 (TRX-263) results and records go through its definers only.
      complete: await attempt(
        tx,
        (i) => i`
        UPDATE liveness_sessions SET status = 'pass', completed_at = now(), sent_to_manual_review = false
         WHERE user_id = ${a}`,
      ),
      completeOther: await attempt(
        tx,
        (i) => i`UPDATE liveness_sessions SET status = 'pass' WHERE user_id = ${b}`,
      ),
      video: await attempt(
        tx,
        (i) => i`UPDATE liveness_sessions SET video_deleted_at = now() WHERE user_id = ${a}`,
      ),
      removeSession: await attempt(
        tx,
        (i) => i`DELETE FROM liveness_sessions WHERE user_id = ${a}`,
      ),
      record: await attempt(
        tx,
        (i) => i`
        INSERT INTO verification_records (user_id, kind, vendor, result, badge_application_id)
        VALUES (${a}, 'phone', 'otp', 'pass', ${own.application})`,
      ),
      recordOnOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO verification_records (user_id, kind, vendor, result, badge_application_id)
        VALUES (${a}, 'phone', 'otp', 'pass', ${theirs.application})`,
      ),
      recordAsOther: await attempt(
        tx,
        (i) => i`
        INSERT INTO verification_records (user_id, kind, vendor, result) VALUES (${b}, 'phone', 'otp', 'pass')`,
      ),
      recordUpdate: await attempt(
        tx,
        (i) => i`UPDATE verification_records SET result = 'fail' WHERE user_id = ${a}`,
      ),
      recordRemove: await attempt(
        tx,
        (i) => i`DELETE FROM verification_records WHERE user_id = ${a}`,
      ),
    }));
    expect(seen).toEqual({
      sessionsOwn: 1,
      sessionsOther: 0,
      recordsOwn: 1,
      recordsOther: 0,
      start: 'ok',
      startPassed: '42501',
      startOther: '42501',
      complete: '42501',
      completeOther: '42501',
      video: '42501',
      removeSession: '42501',
      record: '42501',
      recordOnOther: '42501',
      recordAsOther: '42501',
      recordUpdate: '42501',
      recordRemove: '42501',
    });
  });
});

describe.skipIf(!ready)('0077 · liveness_sessions results', () => {
  test('a result is recorded once with its completion time; manual review is never withdrawn', async () => {
    const [done] = await worker<{ id: string }[]>`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status, completed_at,
                                     sent_to_manual_review)
      VALUES (${a}, 'test', ${`p0461-${randomUUID()}`}, 2, 'pass', now(), true) RETURNING id`;
    const [open] = await worker<{ id: string }[]>`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no)
      VALUES (${a}, 'test', ${`p0461-${randomUUID()}`}, 3) RETURNING id`;
    try {
      const seen = await asMember(a, async (tx) => ({
        changeResult: await attempt(
          tx,
          (i) =>
            i`UPDATE liveness_sessions SET status = 'fail', completed_at = now() WHERE id = ${done!.id}`,
        ),
        noTime: await attempt(
          tx,
          (i) => i`UPDATE liveness_sessions SET status = 'pass' WHERE id = ${open!.id}`,
        ),
        timeOnly: await attempt(
          tx,
          (i) => i`UPDATE liveness_sessions SET completed_at = now() WHERE id = ${done!.id}`,
        ),
        withdrawReview: await attempt(
          tx,
          (i) =>
            i`UPDATE liveness_sessions SET sent_to_manual_review = false WHERE id = ${done!.id}`,
        ),
        askReview: await attempt(
          tx,
          (i) =>
            i`UPDATE liveness_sessions SET sent_to_manual_review = true WHERE id = ${open!.id}`,
        ),
        record: await attempt(
          tx,
          (i) =>
            i`UPDATE liveness_sessions SET status = 'pass', completed_at = now() WHERE id = ${open!.id}`,
        ),
      }));
      expect(seen).toEqual({
        changeResult: '42501',
        noTime: '42501',
        timeOnly: '42501',
        withdrawReview: '42501',
        // Since migration 0088 (TRX-263) the member API has no UPDATE on liveness_sessions.
        askReview: '42501',
        record: '42501',
      });
    } finally {
      await worker`DELETE FROM liveness_sessions WHERE id IN (${done!.id}, ${open!.id})`;
    }
  });
});

describe.skipIf(!ready)('0077 · badge review reminder', () => {
  test('a member clears the reminder only with the resubmit, and never sets one', async () => {
    const set = await asMember(a, (tx) =>
      attempt(
        tx,
        (i) =>
          i`UPDATE badge_applications SET reminder_sent_at = now() WHERE id = ${own.application}`,
      ),
    );
    await worker`UPDATE badge_applications SET reminder_sent_at = now() WHERE id = ${own.application}`;
    try {
      const clearAlone = await asMember(a, (tx) =>
        attempt(
          tx,
          (i) =>
            i`UPDATE badge_applications SET reminder_sent_at = NULL WHERE id = ${own.application}`,
        ),
      );
      expect({ set, clearAlone }).toEqual({ set: '42501', clearAlone: '42501' });
    } finally {
      await worker`UPDATE badge_applications SET reminder_sent_at = NULL WHERE id = ${own.application}`;
    }
  });

  test('the submit may clear the reminder but never set it', async () => {
    const paid = await purchase(a);
    await worker`UPDATE badge_applications SET reminder_sent_at = now() - interval '1 day' WHERE id = ${own.application}`;
    try {
      const seen = await asMember(a, async (tx) => ({
        submitSetting: await attempt(
          tx,
          (i) => i`
          UPDATE badge_applications SET status = 'submitted', submitted_at = now(),
                 payment_transaction_id = ${paid}, reminder_sent_at = now()
           WHERE id = ${own.application}`,
        ),
        submitClearing: await attempt(
          tx,
          (i) => i`
          UPDATE badge_applications SET status = 'submitted', submitted_at = now(),
                 payment_transaction_id = ${paid}, reminder_sent_at = NULL
           WHERE id = ${own.application}`,
        ),
      }));
      expect(seen).toEqual({ submitSetting: '42501', submitClearing: 'ok' });
    } finally {
      await worker`UPDATE badge_applications SET reminder_sent_at = NULL WHERE id = ${own.application}`;
    }
  });
});

describe.skipIf(!ready)('0077 · badge review deadline', () => {
  test('sla_due_at changes only with the submit', async () => {
    const seen = await asMember(a, (tx) =>
      attempt(
        tx,
        (i) => i`UPDATE badge_applications SET sla_due_at = now() WHERE id = ${own.application}`,
      ),
    );
    expect(seen).toBe('42501');
  });
});

describe.skipIf(!ready)('0077 · dealbreaker_match_count()', () => {
  test('counts shown candidates that meet every saved deal-breaker, consent-gated ones under consent', async () => {
    const seen = await asMember(a, async (tx) => {
      const [all] = await tx<{ n: number }[]>`
        SELECT dealbreaker_match_count(${a}, ${[b, b, e, g, h, k, sus, a]}::uuid[]) AS n`;
      // The existing count's direct read: the consent-gated set of another member reads nothing.
      const direct = await rows(tx`
        SELECT 1 FROM profile_answers WHERE user_id = ANY(${[b, e, g]}) AND set_key = 'faith'`);
      return { count: all!.n, direct };
    });
    expect(seen).toEqual({ count: 1, direct: 0 });
  });

  test('with no saved deal-breaker every shown candidate counts, and nothing else is returned', async () => {
    const seen = await asMember(b, async (tx) => {
      const result = await tx<Record<string, unknown>[]>`
        SELECT dealbreaker_match_count(${b}, ${[a, b, e, h, k, sus]}::uuid[]) AS n`;
      return { columns: Object.keys(result[0]!), n: result[0]!.n };
    });
    expect(seen).toEqual({ columns: ['n'], n: 3 });
    const [fn] = await owner<{ result: string; definer: boolean }[]>`
      SELECT pg_get_function_result(p.oid) AS result, p.prosecdef AS definer
        FROM pg_proc p WHERE p.proname = 'dealbreaker_match_count'`;
    expect(fn).toEqual({ result: 'integer', definer: true });
  });

  test('another member’s count and a call with no member context are refused', async () => {
    const seen = await asMember(b, async (tx) => ({
      mismatch: await attempt(
        tx,
        (i) => i`SELECT dealbreaker_match_count(${a}, ${[b, e]}::uuid[])`,
      ),
    }));
    let noContext = 'ok';
    await api`SELECT dealbreaker_match_count(${a}, ${[b]}::uuid[])`.catch((error: unknown) => {
      noContext = (error as { code?: string }).code ?? String(error);
    });
    const [grants] = await owner<{ api: boolean; admin: boolean; publicRole: boolean }[]>`
      SELECT has_function_privilege('app_api', 'dealbreaker_match_count(uuid, uuid[])', 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', 'dealbreaker_match_count(uuid, uuid[])', 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname = 'dealbreaker_match_count' AND x.grantee = 0) AS "publicRole"`;
    expect({ ...seen, noContext, ...grants! }).toEqual({
      mismatch: '42501',
      noContext: '42501',
      api: true,
      admin: false,
      publicRole: false,
    });
  });

  test('one candidate at a time: consent, block and status all hold for a single-candidate call', async () => {
    const one = (candidate: string) =>
      asMember(a, async (tx) =>
        Number(
          (
            await tx<
              { n: number }[]
            >`SELECT dealbreaker_match_count(${a}, ${[candidate]}::uuid[]) AS n`
          )[0]!.n,
        ),
      );
    // b meets every deal-breaker under a granted consent; e withdrew its faith consent; k blocked a;
    // sus is suspended; g answers drink otherwise.
    expect({
      b: await one(b),
      e: await one(e),
      k: await one(k),
      sus: await one(sus),
      g: await one(g),
    }).toEqual({
      b: 1,
      e: 0,
      k: 0,
      sus: 0,
      g: 0,
    });
  });

  test('a lifted block counts the candidate again', async () => {
    const count = () =>
      asMember(a, async (tx) =>
        Number(
          (await tx<{ n: number }[]>`SELECT dealbreaker_match_count(${a}, ${[b]}::uuid[]) AS n`)[0]!
            .n,
        ),
      );
    await worker`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${a}, ${b}, 'spec_profile')`;
    try {
      const blocked = await count();
      await worker`UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list' WHERE blocker_id = ${a} AND blocked_id = ${b}`;
      expect({ blocked, lifted: await count() }).toEqual({ blocked: 0, lifted: 1 });
    } finally {
      await worker`DELETE FROM blocks WHERE blocker_id = ${a} AND blocked_id = ${b}`;
    }
  });

  test('only the viewer’s own deal-breakers apply, not another member’s', async () => {
    // h makes kids a deal-breaker. a saved a kids option but not as a deal-breaker, and b has no
    // kids answer: were h's section read, a's kids option would rule b out.
    await worker`
      INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker) VALUES (${h}, 'kids', true)`;
    await worker`
      INSERT INTO partner_preference_options (user_id, option_id, set_key)
      SELECT ${h}, id, set_key FROM options WHERE set_key = 'kids' AND key = 'has_children'`;
    try {
      const seen = await asMember(a, async (tx) =>
        Number(
          (await tx<{ n: number }[]>`SELECT dealbreaker_match_count(${a}, ${[b]}::uuid[]) AS n`)[0]!
            .n,
        ),
      );
      expect(seen).toBe(1);
    } finally {
      await worker`DELETE FROM partner_preference_options WHERE user_id = ${h}`;
      await worker`DELETE FROM partner_preference_sections WHERE user_id = ${h}`;
    }
  });

  test('dealBreakerCount() and dealbreakerMatchCountSql() call it in a member transaction', async () => {
    const counted = await withMemberTx(member, a, (tx) => dealBreakerCount(tx, a, [b, e, g, h, k]));
    const inline = await withMemberTx(member, a, async (tx) => {
      const [row] = await tx.execute<{ n: number }>(
        dsql`SELECT ${dealbreakerMatchCountSql(dsql`${a}::uuid`, dsql`ARRAY[${b}::uuid, ${g}::uuid]`)} AS n`,
      );
      return Number(row!.n);
    });
    const none = await withMemberTx(member, a, (tx) => dealBreakerCount(tx, a, []));
    expect({ counted, inline, none }).toEqual({ counted: 1, inline: 1, none: 0 });
    await expect(
      withMemberTx(member, a, (tx) => dealBreakerCount(tx, a, ['not-a-uuid,x'])),
    ).rejects.toThrow(TypeError);
  });
});
