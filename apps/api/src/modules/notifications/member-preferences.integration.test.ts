import { createDatabase } from '@1minitman/db';
import { afterAll, describe, expect, test } from 'bun:test';
import { ActivityPageSchema } from '@1minitman/contracts';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { createMemberActivity } from './infrastructure/member-activity';
import { createMemberPreferences } from './infrastructure/member-preferences';

// MOD-11-API-03 on the local PostgreSQL: the NT1 and D16 stores run as app_api against the seeded
// catalogue. Every check names the seeded categories it needs and passes with other suites' rows
// present (templates, categories and members they add). Every row here is synthetic and goes
// with its fixture users.
const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = Boolean(urls.member && urls.owner);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Preference tests need DATABASE_URL and DATABASE_MIGRATION_URL in CI');
}

const owner = ready ? postgres(urls.owner!, { max: 2, onnotice: () => {} }) : null;
const database = ready
  ? createDatabase({ url: urls.member!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const preferences = database ? createMemberPreferences(database) : null;
const activity = database ? createMemberActivity(database) : null;
const users: string[] = [];
const broadcasts: string[] = [];

afterAll(async () => {
  if (!owner) return;
  if (users.length > 0) {
    // `consent_records` is append-only: its trigger refuses even the cascade, so the fixture
    // consents go first with triggers off, as in onboarding.integration.test.ts.
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM consent_records WHERE user_id = ANY(${users}::uuid[])`;
    });
    await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
  }
  // P-1416: after the members, whose inbox rows (which name the broadcasts) went with them.
  if (broadcasts.length > 0) {
    await owner`DELETE FROM broadcast_campaigns WHERE id = ANY(${broadcasts}::uuid[])`;
  }
  await owner.end();
  await database?.close();
});

const member = async () => {
  const userId = randomUUID();
  users.push(userId);
  await owner!`INSERT INTO users (id, email, first_name)
    VALUES (${userId}, ${`prefs-api-${userId}@example.test`}, 'Test')`;
  return userId;
};

const consent = (userId: string, action: 'granted' | 'withdrawn', at: string) => owner!`
  INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
  VALUES (${userId}, 'marketing', ${action}, 'v1', 'NT1', ${at}::timestamptz)`;

const refusal = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return error.code;
    throw error;
  }
  throw new Error('expected a refusal');
};

type Answer = Awaited<ReturnType<NonNullable<typeof preferences>['read']>>;
const category = (answer: Answer, key: string) => answer.categories.find((c) => c.key === key);
const switchOf = (answer: Answer, key: string, channel: 'push' | 'email') =>
  category(answer, key)?.switches.find((s) => s.channel === channel);

const inbox = async (userId: string, count: number, read = false) => {
  for (let i = 0; i < count; i += 1) {
    await owner!`INSERT INTO inbox_items (user_id, template_code, params, deep_link, read_at,
                                          created_at)
      VALUES (${userId}, 'N03', ${owner!.json({ name: `Row ${i}` })}, 'D5-Match',
              ${read ? new Date().toISOString() : null}, now() - ${`${i} minutes`}::interval)`;
  }
};
const unreadOf = async (userId: string) => {
  const [row] = await owner!<{ n: number }[]>`
    SELECT count(*)::int AS n FROM inbox_items WHERE user_id = ${userId} AND read_at IS NULL`;
  return row!.n;
};

describe.skipIf(!ready)('NT1 preferences on PostgreSQL (app_api)', () => {
  test('a new member reads the seeded defaults and the settings column defaults', async () => {
    const answer = await preferences!.read(await member());
    expect(category(answer, 'likes')).toEqual({
      key: 'likes',
      label_key: 'ncat.likes',
      is_transactional: false,
      is_marketing: false,
      switches: [{ channel: 'push', enabled: true, locked: false }],
    });
    // Billing: transactional, every switch locked on (rule 5).
    expect(category(answer, 'billing')?.switches).toEqual([
      { channel: 'push', enabled: true, locked: true },
      { channel: 'email', enabled: true, locked: true },
    ]);
    // News: no template, both switches, off by default (rule 6).
    expect(category(answer, 'news')?.switches).toEqual([
      { channel: 'push', enabled: false, locked: false },
      { channel: 'email', enabled: false, locked: false },
    ]);
    // Groups: off by default.
    expect(switchOf(answer, 'groups', 'push')).toEqual({
      channel: 'push',
      enabled: false,
      locked: false,
    });
    const keys = answer.categories.map((c) => c.key);
    for (const [before, after] of [
      ['likes', 'msgs'],
      ['msgs', 'groups'],
      ['news', 'billing'],
      ['billing', 'security'],
    ]) {
      expect(keys.indexOf(before!)).toBeLessThan(keys.indexOf(after!));
    }
    expect(answer.quiet_hours).toEqual({ enabled: true, start: '23:00', end: '07:00' });
    expect(answer.discreet_mode).toBe(false);
    expect(answer.marketing_consent).toBe(false);
    expect(answer.push_permission).toBe('not_registered');
  });

  test('with no settings row, quiet hours are notifications.quiet_start and quiet_end (P-1000)', async () => {
    const before = await owner!<{ key: string; value: unknown }[]>`
      SELECT key, value FROM remote_config
       WHERE key IN ('notifications.quiet_start', 'notifications.quiet_end')`;
    const set = (key: string, value: string) =>
      // `::text` first: postgres.js would JSON-encode a string bound straight to `jsonb`.
      owner!`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${key}`;
    try {
      await set('notifications.quiet_start', '"22:30"');
      await set('notifications.quiet_end', '"06:15"');
      expect((await preferences!.read(await member())).quiet_hours).toEqual({
        enabled: true,
        start: '22:30',
        end: '06:15',
      });
      // A value that is not a clock time: the column default for that end.
      await set('notifications.quiet_start', '"25:00"');
      expect((await preferences!.read(await member())).quiet_hours).toEqual({
        enabled: true,
        start: '23:00',
        end: '06:15',
      });
    } finally {
      for (const row of before) await set(row.key, JSON.stringify(row.value));
    }
  });

  test('switches, quiet hours and discreet mode are saved and read back', async () => {
    const userId = await member();
    const answer = await preferences!.update(userId, {
      preferences: [
        { category: 'likes', channel: 'push', enabled: false },
        { category: 'groups', channel: 'push', enabled: true },
        { category: 'billing', channel: 'push', enabled: true },
      ],
      quiet_hours: { start: '22:30', end: '06:15' },
      discreet_mode: true,
    });
    expect(switchOf(answer, 'likes', 'push')?.enabled).toBe(false);
    expect(switchOf(answer, 'groups', 'push')?.enabled).toBe(true);
    expect(answer.quiet_hours).toEqual({ enabled: true, start: '22:30', end: '06:15' });
    expect(answer.discreet_mode).toBe(true);
    expect(await preferences!.read(userId)).toEqual(answer);
    // The locked switch turned on is not stored.
    const stored = await owner!<{ category_key: string }[]>`
      SELECT category_key FROM notification_preferences WHERE user_id = ${userId}
       ORDER BY category_key`;
    expect(stored.map((r) => r.category_key)).toEqual(['groups', 'likes']);
  });

  test('a change of one part leaves the other settings as they are', async () => {
    const userId = await member();
    await owner!`INSERT INTO user_settings (user_id, theme, discreet_mode, quiet_hours_enabled)
      VALUES (${userId}, 'dark', true, false)`;
    const answer = await preferences!.update(userId, { quiet_hours: { start: '21:00' } });
    expect(answer.quiet_hours).toEqual({ enabled: false, start: '21:00', end: '07:00' });
    expect(answer.discreet_mode).toBe(true);
    const [row] = await owner!<{ theme: string }[]>`
      SELECT theme::text AS theme FROM user_settings WHERE user_id = ${userId}`;
    expect(row?.theme).toBe('dark');
  });

  test('a refused change saves nothing: locked 409, marketing without consent 403', async () => {
    const userId = await member();
    expect(
      await refusal(
        preferences!.update(userId, {
          preferences: [
            { category: 'likes', channel: 'push', enabled: false },
            { category: 'security', channel: 'push', enabled: false },
          ],
          discreet_mode: true,
        }),
      ),
    ).toBe('category_locked');
    expect(
      await refusal(
        preferences!.update(userId, {
          preferences: [{ category: 'news', channel: 'email', enabled: true }],
          quiet_hours: { enabled: false },
        }),
      ),
    ).toBe('consent_missing');
    const after = await preferences!.read(userId);
    expect(switchOf(after, 'likes', 'push')?.enabled).toBe(true);
    expect(after.discreet_mode).toBe(false);
    expect(after.quiet_hours.enabled).toBe(true);
    const [row] = await owner!<{ n: number }[]>`
      SELECT (SELECT count(*) FROM notification_preferences WHERE user_id = ${userId})
           + (SELECT count(*) FROM user_settings WHERE user_id = ${userId}) AS n`;
    expect(Number(row?.n)).toBe(0);
  });

  test('marketing reads on only while the newest consent is granted', async () => {
    const userId = await member();
    await consent(userId, 'granted', '2026-12-01T00:00:00Z');
    const on = await preferences!.update(userId, {
      preferences: [{ category: 'news', channel: 'email', enabled: true }],
    });
    expect(on.marketing_consent).toBe(true);
    expect(switchOf(on, 'news', 'email')?.enabled).toBe(true);
    await consent(userId, 'withdrawn', '2026-12-02T00:00:00Z');
    const withdrawn = await preferences!.read(userId);
    expect(withdrawn.marketing_consent).toBe(false);
    expect(switchOf(withdrawn, 'news', 'email')?.enabled).toBe(false);
  });

  test("the permission summary comes from the member's active tokens", async () => {
    const userId = await member();
    const deviceId = randomUUID();
    await owner!`INSERT INTO devices (id, user_id, fingerprint_hash, platform)
      VALUES (${deviceId}, ${userId}, sha256(${deviceId}::text::bytea), 'ios')`;
    const add = (permission: string, active: boolean) => owner!`
      INSERT INTO push_tokens (user_id, device_id, token, platform, os_permission, is_active)
      VALUES (${userId}, ${deviceId}, ${`ExpoPushToken[p${randomUUID().replaceAll('-', '')}]`},
              'ios', ${permission}, ${active})`;
    await add('granted', false);
    await add('denied', true);
    expect((await preferences!.read(userId)).push_permission).toBe('denied');
    await add('provisional', true);
    expect((await preferences!.read(userId)).push_permission).toBe('granted');
  });
});

describe.skipIf(!ready)('D16 activity on PostgreSQL (app_api)', () => {
  test("pages the member's rows newest first, with the template keys and the unread count", async () => {
    const userId = await member();
    const other = await member();
    await inbox(userId, 30);
    await inbox(userId, 2, true);
    await inbox(other, 3);
    const first = await activity!.list(userId, { limit: 25 });
    expect(first.items).toHaveLength(25);
    expect(first.has_more).toBe(true);
    expect(first.unread_count).toBe(30);
    expect(first.items[0]).toEqual({
      kind: 'template',
      id: expect.any(String),
      template_code: 'N03',
      title_key: 'n03.title',
      body_key: 'n03.body',
      params: { name: 'Row 0' },
      deep_link: 'D5-Match',
      group_key: null,
      read_at: expect.any(String),
      created_at: expect.stringMatching(/Z$/),
      actor: null,
    });
    const second = await activity!.list(userId, { limit: 25, cursor: first.next_cursor! });
    expect(second.items).toHaveLength(7);
    expect(second.has_more).toBe(false);
    const all = [...first.items, ...second.items];
    expect(new Set(all.map((i) => i.id)).size).toBe(32);
    const times = all.map((i) => Date.parse(i.created_at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  // P-1416 (TRX-1191, migration 0377; GAP-MOD11-53): a broadcast's in-app content reads as a
  // `broadcast` item with the copy sent, beside the template items, and counts as unread.
  test('P-1416: a broadcast row reads as kind broadcast with its copy and broadcast_id; both kinds count and are marked read; another member’s stay out', async () => {
    const userId = await member();
    const other = await member();
    const [campaign] = await owner!<{ id: string }[]>`
      INSERT INTO broadcast_campaigns (name, category_key, channels, audience, content)
      SELECT 'p1416 read', c.key, '{in_app}', '{}'::jsonb,
             ${owner!.json({ in_app: { en: { title: 'Hello', body: 'Body' } } })}
        FROM notification_categories c ORDER BY c.key LIMIT 1
      RETURNING id::text AS id`;
    broadcasts.push(campaign!.id);
    const broadcastRow = (to: string, title: string) => owner!`
      INSERT INTO inbox_items (user_id, broadcast_id, params, deep_link, created_at)
      VALUES (${to}, ${campaign!.id}::uuid, ${owner!.json({ title, body: 'Body' })}, 'D16',
              now() + interval '1 minute')`;
    await inbox(userId, 1);
    await broadcastRow(userId, 'Hello');
    await broadcastRow(other, 'Not yours');
    const page = await activity!.list(userId, { limit: 25 });
    expect(page.unread_count).toBe(2);
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toEqual({
      kind: 'broadcast',
      id: expect.any(String),
      broadcast_id: campaign!.id,
      title: 'Hello',
      body: 'Body',
      deep_link: 'D16',
      group_key: null,
      read_at: null,
      created_at: expect.stringMatching(/Z$/),
      actor: null,
    });
    expect(page.items[1]).toMatchObject({ kind: 'template', template_code: 'N03' });
    expect(ActivityPageSchema.parse(page)).toEqual(page);
    expect(await activity!.readAll(userId)).toBe(2);
    expect(await unreadOf(userId)).toBe(0);
    expect(await unreadOf(other)).toBe(1);
  });

  test("read-all marks the caller's rows only; another member's stay unread", async () => {
    const userId = await member();
    const other = await member();
    await inbox(userId, 4);
    await inbox(other, 3);
    expect(await activity!.readAll(userId)).toBe(4);
    expect(await unreadOf(userId)).toBe(0);
    expect(await unreadOf(other)).toBe(3);
    expect(await activity!.readAll(userId)).toBe(0);
    expect((await activity!.list(userId, { limit: 25 })).unread_count).toBe(0);
    expect((await activity!.list(other, { limit: 25 })).unread_count).toBe(3);
  });
});

// P-1415 (TRX-1190; GAP-MOD11-71; coordinator, 1 Jan 2027): a row's actor, shown as the chat
// thread shows another member, and only when the viewer may see them.
describe.skipIf(!ready)('D16 activity: the actor (P-1415)', () => {
  const signed: [string, string][] = [];
  const withPhotos = database
    ? createMemberActivity(database, (userId, mediaId) => {
        signed.push([userId, mediaId]);
        return Promise.resolve({
          url: `https://media.example.test/${mediaId}`,
          variants: { avatar: null, card: null, full: null },
        });
      })
    : null;

  /** A member the rows can be about: a profile, and a main photo in the given review state. */
  const actorOf = async (
    options: {
      status?: 'active' | 'restricted' | 'suspended' | 'banned' | 'deleted';
      hidden?: boolean;
      photo?: 'approved' | 'pending';
      verified?: boolean;
    } = {},
  ) => {
    const id = randomUUID();
    users.push(id);
    const status = options.status ?? 'active';
    // Letters only: a nickname with runs of digits reads as a contact (ck_profiles_nickname_contact).
    const nickname = `Act${id.replace(/[^a-f]/g, '').slice(0, 8)}x`;
    // `users` holds is_verified = (verified_at IS NOT NULL).
    const verifiedAt = options.verified ? new Date().toISOString() : null;
    await owner!`INSERT INTO users (id, email, first_name, status, is_verified, verified_at,
                                    deleted_at)
      VALUES (${id}, ${`actor-${id}@example.test`}, 'Actor', ${status}::account_status_t,
              ${options.verified ?? false}, ${verifiedAt},
              ${status === 'deleted' ? new Date().toISOString() : null})`;
    await owner!`INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in,
                                       intention, is_hidden)
      VALUES (${id}, ${nickname}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ${options.hidden ?? false})`;
    let mediaId: string | null = null;
    if (options.photo) {
      mediaId = randomUUID();
      const approved = options.photo === 'approved';
      await owner!`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                  face_match, moderation_status, variants)
        VALUES (${mediaId}, ${id}, 'photo', ${`u/${id}/${mediaId}`}, 'image/jpeg', 1000,
                ${approved ? 'active' : 'processing'}, 'match', ${approved ? 'approved' : 'pending'},
                ${owner!.json({ review: { key: `u/${id}/${mediaId}/review.jpg`, mime: 'image/jpeg' } })})`;
      await owner!`INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        VALUES (${id}, ${mediaId}, 'photo', 1, true)`;
    }
    return { id, nickname, mediaId };
  };
  /** One D16 row for `viewer` about `actor` (N01: the member who liked them). */
  const rowAbout = (viewer: string, actor: string | null) => owner!`
    INSERT INTO inbox_items (user_id, template_code, params, deep_link, actor_user_id)
    VALUES (${viewer}, 'N01', ${owner!.json({})}, 'D5-Likes', ${actor})`;
  const actorSeenBy = async (viewer: string) => {
    const page = await withPhotos!.list(viewer, { limit: 25 });
    expect(page.items).toHaveLength(1);
    return page.items[0]!.actor;
  };
  const block = (blocker: string, blocked: string) => owner!`
    INSERT INTO blocks (blocker_id, blocked_id, surface, undo_until)
    VALUES (${blocker}, ${blocked}, 'spec_profile', now() - interval '1 minute')`;

  test('shown as the chat thread shows them: nickname, the signed main photo with its sizes, verified', async () => {
    const viewer = await member();
    const actor = await actorOf({ photo: 'approved', verified: true });
    await rowAbout(viewer, actor.id);
    expect(await actorSeenBy(viewer)).toEqual({
      user_id: actor.id,
      nickname: actor.nickname,
      photo_url: `https://media.example.test/${actor.mediaId}`,
      photo_media_id: actor.mediaId,
      photo_variants: { avatar: null, card: null, full: null },
      is_verified: true,
    });
    expect(signed).toContainEqual([actor.id, actor.mediaId!]);
  });

  test('a row that names no one has no actor', async () => {
    const viewer = await member();
    await rowAbout(viewer, null);
    expect(await actorSeenBy(viewer)).toBeNull();
  });

  test('a block either way: no actor; the row stays', async () => {
    const viewer = await member();
    const blockedByViewer = await actorOf();
    await rowAbout(viewer, blockedByViewer.id);
    await block(viewer, blockedByViewer.id);
    expect(await actorSeenBy(viewer)).toBeNull();

    const other = await member();
    const blocker = await actorOf();
    await rowAbout(other, blocker.id);
    await block(blocker.id, other);
    expect(await actorSeenBy(other)).toBeNull();
  });

  test("the viewer's own Hide (D4): no actor for them; another member still sees the actor", async () => {
    const viewer = await member();
    const control = await member();
    const actor = await actorOf();
    await rowAbout(viewer, actor.id);
    await rowAbout(control, actor.id);
    await owner!`INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${viewer}, ${actor.id})`;
    expect(await actorSeenBy(viewer)).toBeNull();
    expect(await actorSeenBy(control)).toMatchObject({ user_id: actor.id });
  });

  test('an account that is not live (suspended, banned, deleted): no actor; restricted is still shown', async () => {
    for (const status of ['suspended', 'banned', 'deleted'] as const) {
      const viewer = await member();
      const actor = await actorOf({ status });
      await rowAbout(viewer, actor.id);
      expect(await actorSeenBy(viewer)).toBeNull();
    }
    const viewer = await member();
    const restricted = await actorOf({ status: 'restricted' });
    await rowAbout(viewer, restricted.id);
    expect(await actorSeenBy(viewer)).toMatchObject({ user_id: restricted.id });
  });

  test('a hidden profile: no actor, as the chat thread shows no name for one', async () => {
    const viewer = await member();
    const actor = await actorOf({ hidden: true });
    await rowAbout(viewer, actor.id);
    expect(await actorSeenBy(viewer)).toBeNull();
  });

  test('a main photo not yet approved: the actor is shown with no photo, and nothing is signed', async () => {
    const viewer = await member();
    const actor = await actorOf({ photo: 'pending' });
    await rowAbout(viewer, actor.id);
    const before = signed.length;
    expect(await actorSeenBy(viewer)).toEqual({
      user_id: actor.id,
      nickname: actor.nickname,
      photo_url: null,
      photo_media_id: null,
      photo_variants: null,
      is_verified: false,
    });
    expect(signed).toHaveLength(before);
  });
});
