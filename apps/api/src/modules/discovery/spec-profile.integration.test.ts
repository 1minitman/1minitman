import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { postgresHiddenProfiles, postgresSpecProfileReader, visibleToViewer } from './index';

// D4's reads and the hide list on PostgreSQL (MOD-07-API-05, P-0431; rules 18 and 22), as the
// viewer (RLS applies). Every row is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
// Clean-up only: `consent_records` is append-only (as in preferences.integration.test.ts).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
// Option-set keys take letters and underscores only (`^[a-z_]{2,40}$`): digits become letters.
const tag = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!);
const SET = `t_${tag}_smoking`;
/** Consent-gated (faith) and not shown on the profile, like the seeded faith set. */
const FAITH = `t_${tag}_faith`;

const ready = Boolean(memberUrl && adminUrl && ownerUrl);

describe.skipIf(!ready)('the spec profile on PostgreSQL (MOD-07-API-05)', () => {
  let database: Database;
  let admin: Database;
  let n = 0;
  const tags: number[] = [];
  const options: Record<string, number> = {};

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    const made = await admin.db.execute<{ id: number }>(sql`
      INSERT INTO vibe_tags (slug, category, label_key)
      VALUES (${`a-${run}`}, 'interest', 'vibe.test'), (${`b-${run}`}, 'interest', 'vibe.test')
      RETURNING id`);
    tags.push(...made.map((row) => Number(row.id)));
    await admin.db.execute(sql`
      INSERT INTO option_sets (key, label_key, needs_consent, multi_select, premium_only,
                               can_be_dealbreaker)
      VALUES (${SET}, 'test.smoking', NULL, false, false, true)`);
    await admin.db.execute(sql`
      INSERT INTO option_sets (key, label_key, needs_consent, multi_select, premium_only,
                               can_be_dealbreaker, show_on_profile)
      VALUES (${FAITH}, 'test.faith', 'faith', false, false, false, false)`);
    const opts = await admin.db.execute<{ id: number; key: string }>(sql`
      INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
      VALUES (${SET}, 'never', 'test.never', 1, false),
             (${SET}, 'pnts', 'test.pnts', 9, true),
             (${FAITH}, 'christian', 'test.christian', 1, false)
      RETURNING id, key`);
    for (const row of opts) options[row.key] = Number(row.id);
  });
  afterAll(async () => {
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM consent_records
                 WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`spec.${run}.%`})`;
    });
    await owner.end();
    await withSharedTablesLock(
      () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`spec.${run}.%`}`),
      adminUrl,
    );
    await admin.db.execute(sql`DELETE FROM option_sets WHERE key IN (${SET}, ${FAITH})`);
    await admin.db.execute(sql`DELETE FROM vibe_tags WHERE slug LIKE ${`%-${run}`}`);
    await database.close();
    await admin.close();
  });

  /** A member at a coarse point `east` hundredths of a degree from the run's spot. */
  const member = async ({
    role: asked,
    east = 0,
    showDistance = true,
    incognito = false,
  }: { role?: string; east?: number; showDistance?: boolean; incognito?: boolean } = {}) => {
    n += 1;
    // P-1034 (TRX-810): Incognito applies only to Gold (discovery.incognito), so an Incognito
    // member is Gold unless the test says otherwise.
    const role = asked ?? (incognito ? 'SUPER' : 'ACTIVE');
    const verified = role !== 'BASIC';
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, is_verified,
                         verified_at, role)
      VALUES (${`spec.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, ${verified},
              ${verified ? sql`now()` : null}, ${role}::member_role_t)
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, bio,
                            location, show_distance, incognito)
      VALUES (${row!.id}::uuid, ${`Spc${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              'Hello', ST_SetSRID(ST_MakePoint(-150 + ${east}::float / 100, -70), 4326)::geography,
              ${showDistance}, ${incognito})`);
    return row!.id;
  };
  const photo = async (
    userId: string,
    status: string,
    isMain: boolean,
    position: number,
    approved = status === 'active',
  ) => {
    const active = status === 'active';
    const [media] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${userId}::uuid, 'photo', ${`s/${run}/${userId}/${position}`}, 'image/jpeg', 100,
              ${status}, ${active ? 'match' : 'pending'}, ${approved ? 'approved' : 'pending'})
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${userId}::uuid, ${media!.id}::uuid, 'photo', ${position}, ${isMain})`);
    return media!.id;
  };
  const reader = () => postgresSpecProfileReader(database);
  const hidden = () => postgresHiddenProfiles(database);
  /** The deck's visibility condition, as the candidate query uses it. */
  const inDeckSource = (viewerId: string, targetId: string) =>
    withMemberTx(database, viewerId, async (tx) => {
      const found = await tx.execute(sql`
        SELECT 1 FROM profiles p
         WHERE p.user_id = ${targetId}::uuid AND ${visibleToViewer(viewerId, 'p')}`);
      return found.length > 0;
    });

  test('the profile row as the viewer may see it, with a distance from coarse points', async () => {
    const viewer = await member();
    const target = await member({ east: 10 });
    expect(await reader().role(viewer)).toBe('ACTIVE');
    const row = await reader().profile(viewer, target);
    expect(row).toMatchObject({
      userId: target,
      nickname: expect.stringMatching(/^Spc/),
      age: expect.any(Number),
      isVerified: true,
      intention: 'long_term',
      bio: 'Hello',
      incognito: false,
      likedViewerOrMatched: false,
    });
    // 0.1° of longitude at 70° S is about 3.8 km.
    expect(row!.distanceKm).toBeGreaterThan(3);
    expect(row!.distanceKm).toBeLessThan(5);
    const hiddenDistance = await member({ east: 10, showDistance: false });
    expect((await reader().profile(viewer, hiddenDistance))!.distanceKm).toBeNull();
    expect(await reader().role(crypto.randomUUID())).toBeNull();
  });

  test('liked the viewer: a live like or somewhat counts; an undone one does not', async () => {
    const viewer = await member();
    const target = await member({ incognito: true });
    await admin.db.execute(sql`
      INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, undone_at, undone_via)
      VALUES (${target}::uuid, ${viewer}::uuid, 'like', ${crypto.randomUUID()}::uuid, now(), 'rewind')`);
    expect((await reader().profile(viewer, target))!.likedViewerOrMatched).toBe(false);
    await admin.db.execute(sql`
      UPDATE reactions SET undone_at = NULL, undone_via = NULL
       WHERE actor_id = ${target}::uuid AND target_id = ${viewer}::uuid`);
    expect((await reader().profile(viewer, target))!.likedViewerOrMatched).toBe(true);
  });

  test('P-1034: Incognito stored but Gold lapsed (Premium now): the profile opens to anyone', async () => {
    const viewer = await member();
    const target = await member({ incognito: true, role: 'CLASSIC' });
    const [row] = await admin.db.execute<{ incognito: boolean }>(sql`
      SELECT incognito FROM profiles WHERE user_id = ${target}::uuid`);
    expect(row!.incognito).toBe(true);
    expect((await reader().profile(viewer, target))?.incognito).toBe(false);
  });

  test('a pass from them is not a like: an Incognito member who passed on the viewer stays hidden', async () => {
    const viewer = await member();
    const target = await member({ incognito: true });
    await admin.db.execute(sql`
      INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
      VALUES (${target}::uuid, ${viewer}::uuid, 'pass', ${crypto.randomUUID()}::uuid)`);
    const row = await reader().profile(viewer, target);
    expect(row!.incognito).toBe(true);
    expect(row!.likedViewerOrMatched).toBe(false);
  });

  test('photos: approved and active only, main first, then by position', async () => {
    const viewer = await member();
    const target = await member();
    // The main photo sits at position 1 (the profile_media CHECK); added last, it still comes first.
    const third = await photo(target, 'active', false, 3);
    await photo(target, 'processing', false, 2);
    // Approved once, hidden since: approved is not enough, it must be active too. (Active but not
    // approved cannot be stored: the media_assets CHECK ties an active photo to approval.)
    await photo(target, 'hidden', false, 4, true);
    const main = await photo(target, 'active', true, 1);
    expect(await reader().photoIds(viewer, target)).toEqual([main, third]);
  });

  /** A clip or voice recording of `userId` (P-0786), approved and active unless told otherwise. */
  const media = async (
    userId: string,
    kind: 'clip' | 'voice_prompt',
    tag: string,
    { status = 'active', durationMs = null }: { status?: string; durationMs?: number | null } = {},
  ) => {
    const active = status === 'active';
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, duration_ms)
      VALUES (${userId}::uuid, ${kind}::media_kind_t, ${`s/${run}/${userId}/${tag}`},
              ${kind === 'clip' ? 'video/mp4' : 'audio/aac'}, 100, ${status}, 'not_required',
              ${active ? 'approved' : 'pending'}, ${durationMs})
      RETURNING id::text AS id`);
    return row!.id;
  };
  const clipSlot = async (userId: string, mediaId: string, position: number, hidden?: string) =>
    admin.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, hidden_reason)
      VALUES (${userId}::uuid, ${mediaId}::uuid, 'clip', ${position}, ${hidden ?? null})`);
  const answer = async (
    userId: string,
    position: number,
    over: { status?: string; text?: string; voice?: string; removed?: boolean } = {},
  ) => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, media_id,
                                  voice_duration_ms, moderation_status, removed_at)
      VALUES (${userId}::uuid, (SELECT id FROM prompts ORDER BY sort, id OFFSET ${position - 1} LIMIT 1),
              ${position}, ${over.voice ? 'voice' : 'text'}::prompt_answer_kind_t,
              ${over.voice ? null : (over.text ?? `Answer ${position}`)}, ${over.voice ?? null}::uuid,
              ${over.voice ? 6500 : null}, ${over.status ?? 'approved'}::moderation_status_t,
              ${over.removed ? sql`now()` : null})
      RETURNING id::text AS id`);
    return row!.id;
  };

  test('P-0786: the clip is the first shown one by position; pending, plan-hidden and later clips are not it', async () => {
    const viewer = await member();
    const target = await member();
    expect(await reader().clip(viewer, target)).toBeNull();
    await clipSlot(target, await media(target, 'clip', 'c1', { status: 'processing' }), 1);
    await clipSlot(target, await media(target, 'clip', 'c2'), 2, 'plan_lapsed');
    const shown = await media(target, 'clip', 'c3', { durationMs: 12000 });
    await clipSlot(target, shown, 3);
    await clipSlot(target, await media(target, 'clip', 'c4'), 4);
    expect(await reader().clip(viewer, target)).toEqual({ mediaId: shown, durationMs: 12000 });
  });

  test('P-0786: prompts are the approved, live answers in position order, text and voice; pending and removed are not; each carries its answer id (P-0839)', async () => {
    const viewer = await member();
    const target = await member();
    const voice = await media(target, 'voice_prompt', 'v1');
    const second = await answer(target, 2, { voice });
    const first = await answer(target, 1, { text: 'Market runs' });
    await answer(target, 3, { status: 'pending' });
    const got = await reader().prompts(viewer, target);
    expect(
      got.map((row) => [
        row.id,
        row.position,
        row.kind,
        row.text,
        row.mediaId,
        row.voiceDurationMs,
      ]),
    ).toEqual([
      [first, 1, 'text', 'Market runs', null, null],
      [second, 2, 'voice', null, voice, 6500],
    ]);
    expect(got.every((row) => row.textKey.length > 0)).toBe(true);

    const other = await member();
    await answer(other, 1, { removed: true });
    expect(await reader().prompts(viewer, other)).toEqual([]);
  });

  test('P-0786: a blocked pair sees no clip and no prompts (row security), both ways', async () => {
    const viewer = await member();
    const target = await member();
    await clipSlot(target, await media(target, 'clip', 'b1'), 1);
    await answer(target, 1, { text: 'Hello' });
    expect(await reader().clip(viewer, target)).not.toBeNull();
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${target}::uuid, ${viewer}::uuid, 'spec_profile')`);
    expect(await reader().clip(viewer, target)).toBeNull();
    expect(await reader().prompts(viewer, target)).toEqual([]);
  });

  test('interests are the vibe tags in order; shared specs are answers both hold, never prefer-not-to-say', async () => {
    const viewer = await member();
    const target = await member();
    await admin.db.execute(sql`
      INSERT INTO profile_vibes (user_id, vibe_tag_id, position)
      VALUES (${target}::uuid, ${tags[1]!}, 1), (${target}::uuid, ${tags[0]!}, 2)`);
    expect(await reader().interests(viewer, target)).toEqual([`b-${run}`, `a-${run}`]);
    for (const id of [viewer, target]) {
      await admin.db.execute(sql`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        VALUES (${id}::uuid, ${options.never!}, ${SET}), (${id}::uuid, ${options.pnts!}, ${SET})`);
    }
    expect(await reader().sharedSpecKeys(viewer, target)).toEqual([`${SET}:never`]);
    expect(await reader().config('discovery.distance_bands_km')).toBeDefined();
  });

  test('a shared consent-gated spec never shows on the spec profile, even under both consents (GAP-MOD04-18)', async () => {
    const viewer = await member();
    const target = await member();
    for (const id of [viewer, target]) {
      await admin.db.execute(sql`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        VALUES (${id}::uuid, ${options.never!}, ${SET}), (${id}::uuid, ${options.christian!}, ${FAITH})`);
    }
    // Each record a second after the one before, so the latest never ties.
    let tick = 0;
    const consent = (id: string, action: 'granted' | 'withdrawn') => {
      tick += 1;
      return admin.db.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
        VALUES (${id}::uuid, 'faith', ${action}::consent_action_t, 'v1', 'P2',
                now() + make_interval(secs => ${tick}::int))`);
    };
    const keys = () => reader().sharedSpecKeys(viewer, target);
    const neither = await keys();
    await consent(viewer, 'granted');
    const viewerOnly = await keys();
    await consent(target, 'granted');
    const both = await keys();
    await consent(target, 'withdrawn');
    const withdrawn = await keys();
    // Consent-gated sets are shared only on a match (the match view), never here.
    expect({ neither, viewerOnly, both, withdrawn }).toEqual({
      neither: [`${SET}:never`],
      viewerOnly: [`${SET}:never`],
      both: [`${SET}:never`],
      withdrawn: [`${SET}:never`],
    });
  });

  test('hide: gone from the spec read and from the deck source; unhide brings both back; repeats are fine', async () => {
    const viewer = await member();
    const target = await member();
    expect(await inDeckSource(viewer, target)).toBe(true);
    expect(await hidden().hide(viewer, target)).toBe('hidden');
    expect(await hidden().hide(viewer, target)).toBe('hidden');
    expect(await reader().profile(viewer, target)).toBeNull();
    expect(await inDeckSource(viewer, target)).toBe(false);
    // The hidden person is not told and still sees the viewer.
    expect(await inDeckSource(target, viewer)).toBe(true);
    expect(await hidden().unhide(viewer, target)).toBe('shown');
    expect(await hidden().unhide(viewer, target)).toBe('shown');
    expect(await reader().profile(viewer, target)).not.toBeNull();
    expect(await inDeckSource(viewer, target)).toBe(true);
  });

  test('MOD-09 rule 12 (GAP-MOD09-25): a blocked pair reads as an unknown member on D4, both ways: no profile, no photos', async () => {
    const viewer = await member();
    const blocker = await member({ east: 5 });
    const blockedByViewer = await member({ east: 6 });
    await photo(blocker, 'active', true, 1);
    await photo(blockedByViewer, 'active', true, 1);
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES
        (${blocker}::uuid, ${viewer}::uuid, 'spec_profile'),
        (${viewer}::uuid, ${blockedByViewer}::uuid, 'spec_profile')`);
    const nobody = crypto.randomUUID();
    const seen = async (target: string) => ({
      profile: await reader().profile(viewer, target),
      photos: await reader().photoIds(viewer, target),
    });
    const unknown = await seen(nobody);
    expect(unknown).toEqual({ profile: null, photos: [] });
    // GET /v1/specs/{id} answers 404 on a null profile (createSpecProfiles), so the member who was
    // blocked gets exactly what an id nobody holds gets, and nothing says why.
    expect(await seen(blocker)).toEqual(unknown);
    expect(await seen(blockedByViewer)).toEqual(unknown);
  });

  test('GET /v1/me/hidden (P-0752): newest first by keyset; someone no longer shown keeps the row without nickname or photo', async () => {
    const viewer = await member();
    const [a, b, c] = [await member(), await member(), await member()];
    const main = await photo(a, 'active', true, 1);
    for (const target of [a, b, c]) expect(await hidden().hide(viewer, target)).toBe('hidden');
    // Fixed times, so the order does not depend on the clock.
    for (const [target, minutes] of [
      [a, 30],
      [b, 20],
      [c, 10],
    ] as const) {
      await admin.db.execute(sql`
        UPDATE hidden_profiles SET created_at = now() - ${minutes} * interval '1 minute'
         WHERE user_id = ${viewer}::uuid AND hidden_user_id = ${target}::uuid`);
    }
    // Another viewer's hides are never listed.
    const other = await member();
    expect(await hidden().hide(other, a)).toBe('hidden');

    const all = await hidden().list(viewer, { cursor: null, limit: 10 });
    expect(all.map((row) => row.userId)).toEqual([c, b, a]);
    expect(all.find((row) => row.userId === a)).toMatchObject({
      nickname: expect.stringMatching(/^Spc/),
      mainPhotoMediaId: main,
    });
    // Keyset: the second page starts after the first page's last row.
    const first = await hidden().list(viewer, { cursor: null, limit: 2 });
    expect(first.map((row) => row.userId)).toEqual([c, b]);
    const second = await hidden().list(viewer, {
      cursor: { key: first[1]!.key, id: first[1]!.userId },
      limit: 2,
    });
    expect(second.map((row) => row.userId)).toEqual([a]);

    // b blocks the viewer and c's account is deleted: both rows stay, with neither name nor photo.
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${b}::uuid, ${viewer}::uuid, 'spec_profile')`);
    await admin.db.execute(sql`
      UPDATE users SET status = 'deleted'::account_status_t, deleted_at = now() WHERE id = ${c}::uuid`);
    const after = await hidden().list(viewer, { cursor: null, limit: 10 });
    expect(after.map((row) => [row.userId, row.nickname, row.mainPhotoMediaId])).toEqual([
      [c, null, null],
      [b, null, null],
      [a, expect.stringMatching(/^Spc/), main],
    ]);
  });

  test('hide and unhide refuse an unknown member and a blocked pair (either way) alike (P-1020); hide refuses self; an unblocked member is hidden and shown again (the control)', async () => {
    const viewer = await member();
    const blocked = await member();
    const blocking = await member();
    const other = await member();
    await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked}::uuid, ${viewer}::uuid, 'spec_profile'),
             (${viewer}::uuid, ${blocking}::uuid, 'spec_profile')`);
    expect(await hidden().hide(viewer, viewer)).toBe('missing');
    expect(await hidden().hide(viewer, crypto.randomUUID())).toBe('missing');
    expect(await hidden().hide(viewer, blocked)).toBe('missing');
    expect(await hidden().hide(viewer, blocking)).toBe('missing');
    // Hidden before the block (as a hide made earlier would be): a refused unhide leaves each
    // hidden, either way round, so the refusal changes nothing.
    await admin.db.execute(sql`
      INSERT INTO hidden_profiles (user_id, hidden_user_id)
      VALUES (${viewer}::uuid, ${blocked}::uuid), (${viewer}::uuid, ${blocking}::uuid)`);
    expect(await hidden().unhide(viewer, crypto.randomUUID())).toBe('missing');
    expect(await hidden().unhide(viewer, blocked)).toBe('missing');
    expect(await hidden().unhide(viewer, blocking)).toBe('missing');
    const stillHidden = await admin.db.execute<{ id: string }>(sql`
      SELECT hidden_user_id::text AS id FROM hidden_profiles WHERE user_id = ${viewer}::uuid`);
    expect(stillHidden.map((row) => row.id).sort()).toEqual([blocked, blocking].sort());
    expect(await hidden().hide(viewer, other)).toBe('hidden');
    expect(await hidden().unhide(viewer, other)).toBe('shown');
    const [rows] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM hidden_profiles
       WHERE user_id = ${viewer}::uuid AND hidden_user_id = ${other}::uuid`);
    expect(rows!.n).toBe(0);
  });
});
