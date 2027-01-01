import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import type { AbuseRuleEvaluator } from '../member-identity';
import type { VariantSigner } from '../member-profile/infrastructure/variant-signer';
import {
  chatMediaSigning,
  createIntroService,
  postgresChatSigner,
  type IntroPresence,
} from './index';

// Intro open and message on PostgreSQL as the member (MOD-08-API-03, P-0446, TRX-247; rules 1–3, 13,
// 14), under the participant policies of TRX-243. Presence, frames, entitlements and the abuse
// rules are doubles; every row is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProblemError) return error.code;
    throw error;
  }
  return 'resolved';
};

/** A presence double: who is present, and whether Redis is reachable. */
const presenceDouble = () => {
  const present = new Set<string>();
  let down = false;
  const presence: IntroPresence = {
    mark: (sessionId, userId) => {
      if (down) return Promise.reject(new Error('redis down'));
      present.add(`${sessionId}:${userId}`);
      return Promise.resolve();
    },
    isPresent: (sessionId, userId) =>
      down
        ? Promise.reject(new Error('redis down'))
        : Promise.resolve(present.has(`${sessionId}:${userId}`)),
  };
  return {
    presence,
    leave: (sessionId: string, userId: string) => present.delete(`${sessionId}:${userId}`),
    setDown: (value: boolean) => {
      down = value;
    },
  };
};

describe.skipIf(!memberUrl || !adminUrl)('intro open and message on PostgreSQL', () => {
  let database: Database;
  let admin: Database;
  let n = 0;
  const frames: { userId: string; type: string; data: Record<string, unknown> }[] = [];
  let entitled = true;
  let verdict: 'clean' | 'warn' | 'block' = 'clean';
  const entitlements: EntitlementResolver = {
    resolve: () =>
      Promise.resolve({
        role: 'ACTIVE',
        plan: 'free',
        isVerified: true,
        isRestricted: false,
        entitlements: { 'intro.one_minute': entitled } as never,
      }),
  };
  /** What the abuse rules were asked to read, in order (P-0804). */
  const checked: { surface: string; text: string }[] = [];
  /** P-1396: run while the abuse check runs, to see what is open then and to race it. */
  let duringCheck: (() => Promise<void>) | undefined;
  const abuse: AbuseRuleEvaluator = {
    evaluate: async (check) => {
      checked.push({ surface: check.surface, text: check.text });
      if (duringCheck) await duringCheck();
      return Promise.resolve(
        verdict === 'clean'
          ? { matches: [], blocked: false }
          : {
              matches: [
                {
                  ruleId: 'r',
                  key: 'k',
                  action: verdict === 'block' ? 'block_inline' : 'warn_receiver',
                },
              ],
              blocked: verdict === 'block',
            },
      );
    },
  };
  const logger = createLogger('error');
  // P-0809: a variant signer double; chat_media_variants() (0230) decides what reaches it.
  const variants: VariantSigner = {
    sign: ({ mediaId }) =>
      Promise.resolve({
        url: `https://media.test/${mediaId}`,
        mime_type: 'audio/ogg',
        expires_at: '2030-01-01T00:00:00.000Z',
      }),
  };
  let double = presenceDouble();
  const service = () =>
    createIntroService({
      database,
      entitlements,
      abuse,
      presence: double.presence,
      publish: (userId, frame) => {
        frames.push({ userId, ...frame });
        return Promise.resolve();
      },
      logger,
      signMedia: chatMediaSigning(variants),
    });

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
  });
  afterAll(async () => {
    await withSharedTablesLock(async () => {
      await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`intro.${run}.%`}`);
    }, adminUrl);
    await database.close();
    await admin.close();
  });

  const user = async () => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`intro.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const intro = async (extra: { untimed?: boolean; expiresIn?: string; status?: string } = {}) => {
    const [a, b] = [await user(), await user()].sort();
    const [match] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day')
      RETURNING id::text AS id`);
    const [session] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO intro_sessions (match_id, user_a, user_b, expires_at, untimed)
      VALUES (${match!.id}::uuid, ${a}::uuid, ${b}::uuid,
              now() + ${extra.expiresIn ?? '1 day'}::interval, ${extra.untimed ?? false})
      RETURNING id::text AS id`);
    return { a: a!, b: b!, matchId: match!.id, id: session!.id };
  };
  /** A session both members opened and started (live). */
  const live = async () => {
    const i = await intro();
    await service().open(i.a, i.id);
    await service().open(i.b, i.id);
    return i;
  };
  /** A voice intro as media.process and media.transcribe leave it (P-0804: with a transcript). */
  const voice = async (
    userId: string,
    status = 'active',
    durationMs = 8000,
    transcript: string | null = 'Hello, nice to meet you',
  ) => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, duration_ms,
                                face_match, moderation_status, transcript)
      VALUES (${userId}::uuid, 'voice_intro', ${`v/${run}/${crypto.randomUUID()}`}, 'audio/ogg', 100,
              ${status}, ${durationMs}, 'not_required', ${status === 'active' ? 'approved' : 'pending'},
              ${transcript})
      RETURNING id::text AS id`);
    return row!.id;
  };
  const setConfig = (key: string, value: unknown) =>
    admin.db.execute(
      sql`UPDATE remote_config SET value = ${JSON.stringify(value)}::jsonb WHERE key = ${key}`,
    );

  test('open needs intro.one_minute, a participant, and an intro neither decided nor expired', async () => {
    const i = await intro();
    entitled = false;
    try {
      expect(await refusal(service().open(i.a, i.id))).toBe('entitlement');
    } finally {
      entitled = true;
    }
    expect(await refusal(service().open(await user(), i.id))).toBe('not_found');
    const late = await intro({ expiresIn: '-1 minute' });
    expect(await refusal(service().open(late.a, late.id))).toBe('expired');
    const decided = await intro();
    await admin.db.execute(sql`
      UPDATE intro_sessions SET status = 'decided', outcome = 'moved_on' WHERE id = ${decided.id}::uuid`);
    // The mover (P-1032: the member who had not chosen reads it as expired, decision tests).
    await admin.db.execute(sql`
      INSERT INTO intro_decisions (intro_session_id, user_id, decision)
      VALUES (${decided.id}::uuid, ${decided.a}::uuid, 'move_on')`);
    expect(await refusal(service().open(decided.a, decided.id))).toBe('already_decided');
    const restricted = await intro();
    await admin.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
      VALUES (${restricted.a}::uuid, 'restricted', '{new_conversations}', 'moderator', 'synthetic')`);
    expect(await refusal(service().open(restricted.a, restricted.id))).toBe('restricted');
  });

  test('after an unmatch or a block the intro cannot be opened or written to, and nobody is told', async () => {
    double = presenceDouble();
    // Unmatched: the intro is gone (410).
    const unmatched = await intro();
    await admin.db.execute(sql`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch',
             ended_by = ${unmatched.a}::uuid
       WHERE id = ${unmatched.matchId}::uuid`);
    frames.length = 0;
    expect(await refusal(service().open(unmatched.b, unmatched.id))).toBe('expired');
    // Blocked (either way): the same answer as an ended match, revealing nothing.
    const blocked = await intro();
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked.a}::uuid, ${blocked.b}::uuid, 'chat_actions')`);
    expect(await refusal(service().open(blocked.b, blocked.id))).toBe('expired');
    expect(await refusal(service().open(blocked.a, blocked.id))).toBe('expired');
    // A live intro, then a block: no message either way.
    const live2 = await live();
    frames.length = 0;
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${live2.b}::uuid, ${live2.a}::uuid, 'chat_actions')`);
    expect(
      await refusal(service().message(live2.a, live2.id, { kind: 'text', body: 'Hi' }, 'en')),
    ).toBe('conversation_not_live');
    const [none] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${live2.id}::uuid`);
    expect(none!.n).toBe(0);
    // An ended match: no message (not live).
    const ended = await live();
    await admin.db.execute(sql`
      UPDATE matches SET status = 'unmatched', ended_at = now(), ended_reason = 'unmatch',
             ended_by = ${ended.a}::uuid
       WHERE id = ${ended.matchId}::uuid`);
    frames.length = 0;
    expect(
      await refusal(service().message(ended.b, ended.id, { kind: 'text', body: 'Hi' }, 'en')),
    ).toBe('conversation_not_live');
    expect(frames).toEqual([]);
  });

  test('rule 2: the first open tells the other member once; the timer starts when both are present', async () => {
    double = presenceDouble();
    frames.length = 0;
    const i = await intro();
    const first = await service().open(i.a, i.id);
    expect(first).toMatchObject({ status: 'waiting', started_at: null, other_opened_at: null });
    expect(first.my_opened_at).not.toBeNull();
    await service().open(i.a, i.id);
    expect(frames.filter((f) => f.type === 'intro.opened')).toEqual([
      {
        userId: i.b,
        type: 'intro.opened',
        data: {
          intro_session_id: i.id,
          match_id: i.matchId,
          user_id: i.a,
          opened_at: first.my_opened_at,
        },
      },
    ]);
    const second = await service().open(i.b, i.id);
    expect(second.status).toBe('live');
    expect(second.duration_s).toBe(60);
    expect(Date.parse(second.ends_at!) - Date.parse(second.started_at!)).toBe(60_000);
    const started = frames.filter((f) => f.type === 'intro.started');
    expect(started.map((f) => f.userId).sort()).toEqual([i.a, i.b].sort());
    expect(started[0]!.data).toMatchObject({
      intro_session_id: i.id,
      duration_s: 60,
      untimed: false,
    });
    // Opening again neither restarts the timer nor sends more frames.
    const count = frames.length;
    expect((await service().open(i.a, i.id)).started_at).toBe(second.started_at);
    expect(frames).toHaveLength(count);
  });

  test('no timer while the other member is away; without Redis, both having opened counts', async () => {
    double = presenceDouble();
    const i = await intro();
    await service().open(i.a, i.id);
    double.leave(i.id, i.a);
    expect((await service().open(i.b, i.id)).status).toBe('waiting');
    double.setDown(true);
    expect((await service().open(i.b, i.id)).status).toBe('live');
    double.setDown(false);
  });

  test('intro.seconds sets the length at start; an untimed intro has no end', async () => {
    double = presenceDouble();
    await withSharedTablesLock(async () => {
      await setConfig('intro.seconds', 45);
      try {
        const i = await live();
        const s = await service().open(i.a, i.id);
        expect(s.duration_s).toBe(45);
        expect(Date.parse(s.ends_at!) - Date.parse(s.started_at!)).toBe(45_000);
      } finally {
        await setConfig('intro.seconds', 60);
      }
    }, adminUrl);
    const u = await intro({ untimed: true });
    await service().open(u.a, u.id);
    const s = await service().open(u.b, u.id);
    expect(s).toMatchObject({ status: 'live', untimed: true, ends_at: null });
  });

  // P-1276 (TRX-1050; 0352): the members' own intro length (D17 Accessibility), decided when the
  // minute starts. Either member's choice applies; untimed wins over extended.
  const chooseTime = (userId: string, time: 'standard' | 'extended' | 'untimed') =>
    admin.db.execute(sql`
      INSERT INTO user_settings (user_id, intro_time) VALUES (${userId}::uuid, ${time}::intro_time_t)
      ON CONFLICT (user_id) DO UPDATE SET intro_time = EXCLUDED.intro_time`);
  const started = async (prefs: { a?: 'extended' | 'untimed'; b?: 'extended' | 'untimed' }) => {
    const i = await intro();
    if (prefs.a) await chooseTime(i.a, prefs.a);
    if (prefs.b) await chooseTime(i.b, prefs.b);
    await service().open(i.a, i.id);
    return service().open(i.b, i.id);
  };

  test('P-1276: either member choosing more time gives the intro intro.extended_seconds; neither, intro.seconds', async () => {
    double = presenceDouble();
    await withSharedTablesLock(async () => {
      await setConfig('intro.seconds', 45);
      await setConfig('intro.extended_seconds', 150);
      try {
        for (const prefs of [{ a: 'extended' as const }, { b: 'extended' as const }]) {
          const s = await started(prefs);
          expect(s).toMatchObject({ status: 'live', untimed: false, duration_s: 150 });
          expect(Date.parse(s.ends_at!) - Date.parse(s.started_at!)).toBe(150_000);
        }
        // Neither chose: as before.
        const plain = await started({});
        expect(plain).toMatchObject({ untimed: false, duration_s: 45 });
      } finally {
        await setConfig('intro.seconds', 60);
        await setConfig('intro.extended_seconds', 120);
      }
    }, adminUrl);
  });

  test('P-1276: either member choosing no timer makes the intro untimed, even if the other chose more time', async () => {
    double = presenceDouble();
    for (const prefs of [
      { a: 'untimed' as const },
      { b: 'untimed' as const },
      { a: 'extended' as const, b: 'untimed' as const },
    ]) {
      const s = await started(prefs);
      expect(s).toMatchObject({ status: 'live', untimed: true, ends_at: null });
    }
  });

  test('P-1276: the length is fixed when the minute starts; a later change does not move it', async () => {
    double = presenceDouble();
    const i = await intro();
    await service().open(i.a, i.id);
    const s = await service().open(i.b, i.id);
    expect(s.untimed).toBe(false);
    await chooseTime(i.a, 'untimed');
    const again = await service().open(i.a, i.id);
    expect(again).toMatchObject({ untimed: false, ends_at: s.ends_at, duration_s: s.duration_s });
  });

  test('one text message each, only while live; the second is refused; both see it on open', async () => {
    double = presenceDouble();
    const waiting = await intro();
    expect(
      await refusal(service().message(waiting.a, waiting.id, { kind: 'text', body: 'Hi' }, 'en')),
    ).toBe('conversation_not_live');
    const i = await live();
    const sent = await service().message(i.a, i.id, { kind: 'text', body: 'Hello 👋🏽' }, 'en');
    expect(sent).toMatchObject({
      intro_session_id: i.id,
      sender_id: i.a,
      kind: 'text',
      body: 'Hello 👋🏽',
      media_id: null,
    });
    expect(await refusal(service().message(i.a, i.id, { kind: 'text', body: 'Again' }, 'en'))).toBe(
      'already_sent',
    );
    expect((await service().open(i.b, i.id)).messages.map((m) => m.body)).toEqual(['Hello 👋🏽']);
    const [row] = await admin.db.execute<{ days: number; verdict: string }>(sql`
      SELECT round(extract(epoch FROM delete_after - created_at) / 86400)::int AS days,
             safety_verdict::text AS verdict
        FROM intro_messages WHERE id = ${sent.id}::uuid`);
    expect(row).toEqual({ days: 30, verdict: 'clean' });
    // Time up: no message any more.
    await admin.db.execute(sql`
      UPDATE intro_sessions SET started_at = now() - interval '2 minutes',
             ends_at = now() - interval '1 minute' WHERE id = ${i.id}::uuid`);
    expect(await refusal(service().message(i.b, i.id, { kind: 'text', body: 'Late' }, 'en'))).toBe(
      'conversation_not_live',
    );
  });

  test('P-1234 (GAP-MOD08-19): a sent message tells the other member alone, by id only; a refused one tells nobody', async () => {
    double = presenceDouble();
    const i = await live();
    frames.length = 0;
    await service().message(i.a, i.id, { kind: 'text', body: 'Hello there' }, 'en');
    expect(frames).toEqual([
      { userId: i.b, type: 'intro.message', data: { intro_session_id: i.id } },
    ]);
    // Never the text: the other member reads the session again.
    expect(JSON.stringify(frames)).not.toContain('Hello there');
    frames.length = 0;
    expect(await refusal(service().message(i.a, i.id, { kind: 'text', body: 'Again' }, 'en'))).toBe(
      'already_sent',
    );
    expect(frames).toEqual([]);
    // The other way round: the sender's partner is told.
    await service().message(i.b, i.id, { kind: 'text', body: 'Hi back' }, 'en');
    expect(frames).toEqual([
      { userId: i.a, type: 'intro.message', data: { intro_session_id: i.id } },
    ]);
  });

  test('P-1234: a frame that cannot be published does not fail the send (best effort, after the commit)', async () => {
    double = presenceDouble();
    const i = await live();
    const failing = createIntroService({
      database,
      entitlements,
      abuse,
      presence: double.presence,
      publish: () => Promise.reject(new Error('relay down')),
      logger,
      signMedia: chatMediaSigning(variants),
    });
    const sent = await failing.message(i.a, i.id, { kind: 'text', body: 'Still sent' }, 'en');
    expect(sent).toMatchObject({ intro_session_id: i.id, sender_id: i.a, body: 'Still sent' });
    expect((await service().open(i.b, i.id)).messages.map((m) => m.body)).toEqual(['Still sent']);
  });

  test('a member outside the pair cannot send an intro message: not_found, nothing written; a participant can (P-1020)', async () => {
    double = presenceDouble();
    const i = await live();
    const stranger = await user();
    frames.length = 0;
    expect(
      await refusal(service().message(stranger, i.id, { kind: 'text', body: 'Hi' }, 'en')),
    ).toBe('not_found');
    const [none] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${i.id}::uuid`);
    expect(none!.n).toBe(0);
    expect(frames).toEqual([]);
    // Control: a participant of the same live intro sends.
    const sent = await service().message(i.b, i.id, { kind: 'text', body: 'Hello' }, 'en');
    expect(sent).toMatchObject({ intro_session_id: i.id, sender_id: i.b, body: 'Hello' });
    const [one] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${i.id}::uuid`);
    expect(one!.n).toBe(1);
  });

  test('text over intro.text_max_chars, a blocked text and a warned one', async () => {
    double = presenceDouble();
    const i = await live();
    expect(
      await refusal(service().message(i.a, i.id, { kind: 'text', body: 'x'.repeat(281) }, 'en')),
    ).toBe('validation');
    verdict = 'block';
    try {
      expect(
        await refusal(service().message(i.a, i.id, { kind: 'text', body: 'Send money' }, 'en')),
      ).toBe('safety_filter');
      const [none] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${i.id}::uuid`);
      expect(none!.n).toBe(0);
      verdict = 'warn';
      const warned = await service().message(i.a, i.id, { kind: 'text', body: 'Hmm' }, 'en');
      const [row] = await admin.db.execute<{ verdict: string }>(sql`
        SELECT safety_verdict::text AS verdict FROM intro_messages WHERE id = ${warned.id}::uuid`);
      expect(row!.verdict).toBe('warned');
    } finally {
      verdict = 'clean';
    }
  });

  test('P-1396: the abuse check runs with no transaction open; a block landing during it refuses the send', async () => {
    double = presenceDouble();
    const [login] = await database.sql<{ name: string }[]>`SELECT current_user AS name`;
    // While the check runs, no member-login session of this database sits in a transaction.
    const i = await live();
    let openDuring = -1;
    duringCheck = async () => {
      const [row] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND usename = ${login!.name}
           AND xact_start IS NOT NULL`);
      openDuring = row!.n;
    };
    try {
      await service().message(i.a, i.id, { kind: 'text', body: 'Hello' }, 'en');
      expect(openDuring).toBe(0);
      // A block between the check and the send: the second transaction checks again and refuses,
      // and nothing is sent, as when the block came first.
      const raced = await live();
      duringCheck = async () => {
        await admin.db.execute(sql`
          INSERT INTO blocks (blocker_id, blocked_id, surface)
          VALUES (${raced.b}::uuid, ${raced.a}::uuid, 'chat_actions')`);
      };
      const before = checked.length;
      expect(
        await refusal(service().message(raced.a, raced.id, { kind: 'text', body: 'Hi' }, 'en')),
      ).toBe('conversation_not_live');
      expect(checked.length).toBe(before + 1);
      const [none] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${raced.id}::uuid`);
      expect(none!.n).toBe(0);
    } finally {
      duringCheck = undefined;
    }
  });

  test('rule 3 boundaries: text of 1 and of intro.text_max_chars is sent; a voice note of exactly intro.voice_max_seconds is sent, one millisecond more is not; the schema holds 20 s', async () => {
    double = presenceDouble();
    const one = await live();
    expect(await service().message(one.a, one.id, { kind: 'text', body: 'x' }, 'en')).toMatchObject(
      { kind: 'text', body: 'x' },
    );
    // 280 characters as the member sees them: emoji count once each.
    const long = '😀'.repeat(280);
    expect(
      await service().message(one.b, one.id, { kind: 'text', body: long }, 'en'),
    ).toMatchObject({ kind: 'text', body: long });
    const two = await live();
    const send = async (member: string, ms: number) =>
      service().message(
        member,
        two.id,
        { kind: 'voice', media_id: await voice(member, 'active', ms) },
        'en',
      );
    // At the seeded 20 s: exactly 20 s is sent.
    expect(await send(two.b, 20000)).toMatchObject({ kind: 'voice', duration_ms: 20000 });
    // Lowered to 19 s: one millisecond over is refused, exactly 19 s is sent.
    await withSharedTablesLock(async () => {
      await setConfig('intro.voice_max_seconds', 19);
      try {
        expect(await refusal(send(two.a, 19001))).toBe('validation');
        expect(await send(two.a, 19000)).toMatchObject({ kind: 'voice', duration_ms: 19000 });
      } finally {
        await setConfig('intro.voice_max_seconds', 20);
      }
    }, adminUrl);
    // Over 20 s no voice intro can exist: media_assets' CHECK refuses it.
    await expect(voice(two.a, 'active', 20001)).rejects.toThrow();
  });

  test('GAP-MOD08-58 (MOD-08 rule 4) and GAP-MOD08-67: an uploaded voice_intro that media.process has not handled (quarantine or processing, no duration, not moderated) is refused as an intro message, 409 media_not_ready', async () => {
    double = presenceDouble();
    const i = await live();
    for (const status of ['quarantine', 'processing']) {
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                  moderation_status)
        VALUES (${i.a}::uuid, 'voice_intro', ${`v/${run}/${crypto.randomUUID()}`}, 'audio/mp4',
                100, ${status}, 'pending')
        RETURNING id::text AS id`);
      expect(
        await refusal(service().message(i.a, i.id, { kind: 'voice', media_id: row!.id }, 'en')),
      ).toBe('media_not_ready');
    }
    // Already approved, with a duration and a transcript: still processing, so not ready yet.
    const [approved] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                moderation_status, duration_ms, transcript)
      VALUES (${i.a}::uuid, 'voice_intro', ${`v/${run}/${crypto.randomUUID()}`}, 'audio/mp4',
              100, 'processing', 'approved', 8000, 'Hello, nice to meet you')
      RETURNING id::text AS id`);
    expect(
      await refusal(service().message(i.a, i.id, { kind: 'voice', media_id: approved!.id }, 'en')),
    ).toBe('media_not_ready');
    const [none] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${i.id}::uuid`);
    expect(none!.n).toBe(0);
  });

  test('GAP-MOD08-67 (P-0862): a voice intro still on its way is 409 media_not_ready (moderation pending or flagged, no transcript); a rejected one, another member’s or another kind stays 422', async () => {
    double = presenceDouble();
    const i = await live();
    const asset = async (
      owner: string,
      over: { kind?: string; status?: string; moderation?: string; transcript?: string | null },
    ) => {
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, duration_ms,
                                  face_match, moderation_status, transcript)
        VALUES (${owner}::uuid, ${over.kind ?? 'voice_intro'}::media_kind_t,
                ${`v/${run}/${crypto.randomUUID()}`}, 'audio/ogg', 100,
                ${over.status ?? 'active'}::media_status_t, 8000, 'not_required',
                ${over.moderation ?? 'approved'}::moderation_status_t,
                ${over.transcript === undefined ? 'Hello, nice to meet you' : over.transcript})
        RETURNING id::text AS id`);
      return row!.id;
    };
    const send = async (id: string) =>
      refusal(service().message(i.a, i.id, { kind: 'voice', media_id: id }, 'en'));
    expect(await send(await asset(i.a, { moderation: 'pending' }))).toBe('media_not_ready');
    expect(await send(await asset(i.a, { moderation: 'flagged' }))).toBe('media_not_ready');
    expect(await send(await asset(i.a, { transcript: null }))).toBe('media_not_ready');
    expect(await send(await asset(i.a, { status: 'rejected', moderation: 'rejected' }))).toBe(
      'validation',
    );
    expect(await send(await asset(i.a, { moderation: 'rejected' }))).toBe('validation');
    expect(await send(await asset(i.b, { moderation: 'pending' }))).toBe('validation');
    expect(await send(await asset(i.b, { status: 'processing' }))).toBe('validation');
    // A rejected voice intro with no transcript is never sendable: 422, not a retry.
    expect(await send(await asset(i.a, { moderation: 'rejected', transcript: null }))).toBe(
      'validation',
    );
    expect(await send(await asset(i.a, { status: 'rejected', transcript: null }))).toBe(
      'validation',
    );
    expect(await send(await asset(i.a, { kind: 'chat_voice', moderation: 'pending' }))).toBe(
      'validation',
    );
    const [none] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${i.id}::uuid`);
    expect(none!.n).toBe(0);
  });

  test('P-0804 (rule 14): an intro voice note is checked by its transcript as message_early at every send; blocked, warned, or with no transcript', async () => {
    double = presenceDouble();
    // Blocked: refused with nothing stored, and refused again when the member sends the same
    // note a second time (the check runs at every send; nothing is cached on the asset).
    verdict = 'block';
    try {
      const i = await live();
      const id = await voice(i.a, 'active', 8000, 'send me money first');
      checked.length = 0;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(
          await refusal(service().message(i.a, i.id, { kind: 'voice', media_id: id }, 'en')),
        ).toBe('safety_filter');
      }
      expect(checked).toEqual([
        { surface: 'message_early', text: 'send me money first' },
        { surface: 'message_early', text: 'send me money first' },
      ]);
      const [none] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${i.id}::uuid`);
      expect(none!.n).toBe(0);
    } finally {
      verdict = 'clean';
    }
    // No transcript yet: 409 media_not_ready (P-0862, GAP-MOD08-67), nothing checked.
    const waiting = await live();
    checked.length = 0;
    expect(
      await refusal(
        service().message(
          waiting.a,
          waiting.id,
          { kind: 'voice', media_id: await voice(waiting.a, 'active', 8000, null) },
          'en',
        ),
      ),
    ).toBe('media_not_ready');
    expect(checked).toEqual([]);
    // Warned: stored warned, as intro text is.
    verdict = 'warn';
    try {
      const warned = await live();
      const sent = await service().message(
        warned.a,
        warned.id,
        { kind: 'voice', media_id: await voice(warned.a) },
        'en',
      );
      const [row] = await admin.db.execute<{ verdict: string }>(sql`
        SELECT safety_verdict::text AS verdict FROM intro_messages WHERE id = ${sent.id}::uuid`);
      expect(row!.verdict).toBe('warned');
    } finally {
      verdict = 'clean';
    }
  });

  test('a voice note: the member’s own, processed, and within intro.voice_max_seconds', async () => {
    double = presenceDouble();
    const i = await live();
    expect(
      await refusal(
        service().message(i.a, i.id, { kind: 'voice', media_id: await voice(i.b) }, 'en'),
      ),
    ).toBe('validation');
    expect(
      await refusal(
        service().message(
          i.a,
          i.id,
          { kind: 'voice', media_id: await voice(i.a, 'processing') },
          'en',
        ),
      ),
    ).toBe('media_not_ready');
    await withSharedTablesLock(async () => {
      await setConfig('intro.voice_max_seconds', 5);
      try {
        expect(
          await refusal(
            service().message(i.a, i.id, { kind: 'voice', media_id: await voice(i.a) }, 'en'),
          ),
        ).toBe('validation');
      } finally {
        await setConfig('intro.voice_max_seconds', 20);
      }
    }, adminUrl);
    const media = await voice(i.a);
    expect(
      await service().message(i.a, i.id, { kind: 'voice', media_id: media }, 'en'),
    ).toMatchObject({
      kind: 'voice',
      body: null,
      media_id: media,
      duration_ms: 8000,
      // P-0809: signed for the sender through chat_media_variants() (0230).
      url: `https://media.test/${media}`,
      url_expires_at: '2030-01-01T00:00:00.000Z',
    });
  });

  test('P-0809: both members read the voice note with its URL; text has none; a member of no session signs nothing', async () => {
    double = presenceDouble();
    const i = await live();
    const media = await voice(i.a);
    await service().message(i.a, i.id, { kind: 'voice', media_id: media }, 'en');
    await service().message(i.b, i.id, { kind: 'text', body: 'Hi there' }, 'en');
    for (const reader of [i.a, i.b]) {
      const messages = (await service().open(reader, i.id)).messages;
      expect(messages.map((m) => [m.kind, m.url, m.url_expires_at])).toEqual([
        ['voice', `https://media.test/${media}`, '2030-01-01T00:00:00.000Z'],
        ['text', null, null],
      ]);
    }
    // The definer, not the session read, decides: an outsider asking for the note gets nothing.
    const outsider = await user();
    const signed = await withMemberTx(database, outsider, (tx) =>
      chatMediaSigning(variants)(tx, outsider, [media]),
    );
    expect(signed.size).toBe(0);
  });

  test('P-0809: the chat signer signs through the definer in the viewer’s own transaction; without storage nothing; no photo signer, no photo', async () => {
    double = presenceDouble();
    const i = await live();
    const media = await voice(i.a);
    await service().message(i.a, i.id, { kind: 'voice', media_id: media }, 'en');
    const signer = postgresChatSigner(database, variants);
    expect([...(await signer.attachments(i.b, [media, media]))]).toEqual([
      // P-0862: the voice note's length comes with its link (chat_media_variants, 0247).
      [
        media,
        {
          url: `https://media.test/${media}`,
          expiresAt: '2030-01-01T00:00:00.000Z',
          durationMs: 8000,
        },
      ],
    ]);
    expect((await signer.attachments(await user(), [media])).size).toBe(0);
    expect((await signer.attachments(i.b, [])).size).toBe(0);
    expect((await postgresChatSigner(database, undefined).attachments(i.b, [media])).size).toBe(0);
    // A rendition the variant signer cannot sign (still processing) is left out, never made up.
    const unsigned = postgresChatSigner(database, { sign: () => Promise.resolve(null) });
    expect((await unsigned.attachments(i.b, [media])).size).toBe(0);
    expect(await signer.photo({ userId: i.a, mediaId: media })).toBeNull();
  });
});
