import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import {
  ensureDraft,
  mainPhotoAccepted,
  markStepDone,
  postgresBadgeStore,
  readApplicationView,
} from './index';

// MOD-06-API-02 on PostgreSQL (P-0410, TRX-221, TRX-220): the lifecycle helpers the step endpoints
// call, B0 and B7. Every row is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)('the badge lifecycle on PostgreSQL', () => {
  let database: Database;
  let admin: Database;
  let n = 0;
  let tagIds: number[] = [];

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    const tags = await admin.db.execute<{ id: number }>(sql`
      INSERT INTO vibe_tags (slug, category, label_key, aliases, popularity)
      SELECT 'tb-' || ${run} || '-' || g, 'interest', 'vibe.test', ARRAY['tbalias' || ${run} || g],
             100 - g
        FROM generate_series(1, 11) g
      RETURNING id`);
    tagIds = tags.map((row) => Number(row.id));
  });
  afterAll(async () => {
    const mine = sql`(SELECT id FROM users WHERE email LIKE ${`badge.${run}.%`})`;
    await admin.db.execute(sql`DELETE FROM badge_applications WHERE user_id IN ${mine}`);
    await admin.db.execute(sql`DELETE FROM transactions WHERE user_id IN ${mine}`);
    await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`badge.${run}.%`}`);
    await admin.db.execute(sql`DELETE FROM vibe_tags WHERE slug LIKE ${`tb-${run}-%`}`);
    await database.close();
    await admin.close();
  });

  const member = async (bio: string | null = null) => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`badge.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, bio)
      VALUES (${row!.id}::uuid, ${`Bdg${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term', ${bio})`);
    return row!.id;
  };
  const mainPhoto = async (userId: string, status: string) => {
    const [media] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${userId}::uuid, 'photo', ${`q/${run}/${userId}`}, 'image/jpeg', 100, ${status},
              ${status === 'active' ? 'match' : 'pending'},
              ${status === 'active' ? 'approved' : 'pending'})
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${userId}::uuid, ${media!.id}::uuid, 'photo', 1, true)`);
  };
  const store = () => postgresBadgeStore(database);
  /** Closes the member's open application as `withdrawn`, paid by a synthetic transaction. */
  const closeApplication = async (userId: string) => {
    await admin.db.execute(sql`
      WITH paid AS (
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents,
                                  payment_method, environment)
        SELECT ${userId}::uuid, p.product_id, p.id, p.provider, ${`tx-${run}-${userId}`},
               ${`idem-${run}-${userId}`}, 'purchase', 'succeeded', p.amount_usd_cents,
               'store', 'sandbox'
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = 'black_badge' AND p.provider IN ('app_store', 'google_play')
         ORDER BY p.version DESC LIMIT 1
        RETURNING id)
      UPDATE badge_applications SET status = 'withdrawn', submitted_at = now(),
             payment_transaction_id = (SELECT id FROM paid)
       WHERE user_id = ${userId}::uuid
         AND status IN ('draft', 'submitted', 'in_review', 'needs_fix')`);
  };
  const context = {
    trigger_surface: 'like',
    pending_action: { kind: 'like', gate: 'black_badge' },
  };

  /** The active web (Flutterwave) Black Badge price, as MOD-10 holds it. */
  const webPrice = async () => {
    const [row] = await admin.db.execute<{ amount: number }>(sql`
      SELECT pr.amount_usd_cents::int AS amount FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'black_badge' AND pr.provider = 'flutterwave' AND pr.is_active
         AND pr.valid_to IS NULL`);
    return row ? Number(row.amount) : null;
  };

  test('B0 with nothing started: no application, the web price, no pending action; no row written', async () => {
    const userId = await member();
    const amount = await webPrice();
    expect(amount).toBeGreaterThan(0);
    expect(await store().overview(userId)).toEqual({
      application: null,
      price: { amount_usd_cents: amount!, currency: 'USD' },
      pending_action: null,
    });
    const rows = await admin.db.execute(sql`
      SELECT 1 FROM badge_applications WHERE user_id = ${userId}::uuid`);
    expect(rows).toHaveLength(0);
  });

  test('B0 with no active web price: price null, though the stores are priced (GAP-MOD06-12, P-0961)', async () => {
    const userId = await member();
    // MOD-10's own row, closed for this test only and put back, under the shared-tables lock.
    const owner = createDatabase({
      url: process.env.DATABASE_MIGRATION_URL ?? '',
      surface: 'admin',
      appEnv: 'local',
      max: 1,
    });
    const flip = (active: boolean) =>
      owner.db.execute(sql`
        UPDATE prices pr SET is_active = ${active}
          FROM products p
         WHERE p.id = pr.product_id AND p.code = 'black_badge' AND pr.provider = 'flutterwave'
           AND pr.valid_to IS NULL`);
    try {
      await withSharedTablesLock(async () => {
        await flip(false);
        try {
          expect((await store().overview(userId)).price).toBeNull();
        } finally {
          await flip(true);
        }
      });
      expect((await store().overview(userId)).price).not.toBeNull();
    } finally {
      await owner.close();
    }
  });

  test('vibes without badge_context only save; with it they start the draft and its pending action', async () => {
    const userId = await member();
    const saved = await store().putVibes(userId, { vibe_tag_ids: tagIds.slice(0, 3) });
    expect(saved).toEqual({ vibe_tag_ids: tagIds.slice(0, 3), application: null });
    const started = await store().putVibes(userId, {
      vibe_tag_ids: [tagIds[3]!, tagIds[1]!, tagIds[2]!],
      badge_context: context,
    });
    expect(started.application).toMatchObject({
      status: 'draft',
      trigger_surface: 'like',
      steps_done: ['vibe'],
      current_step: 'phone',
    });
    const vibes = await admin.db.execute<{ id: number; position: number; source: string }>(sql`
      SELECT vibe_tag_id AS id, position, source FROM profile_vibes
       WHERE user_id = ${userId}::uuid ORDER BY position`);
    expect(vibes.map((v) => [Number(v.id), v.position, v.source])).toEqual([
      [tagIds[3]!, 0, 'user'],
      [tagIds[1]!, 1, 'user'],
      [tagIds[2]!, 2, 'user'],
    ]);
    const overview = await store().overview(userId);
    expect(overview.pending_action).toMatchObject({ kind: 'like', gate: 'black_badge' });
  });

  test('an inactive or unknown tag is refused, nothing written', async () => {
    const userId = await member();
    await admin.db.execute(sql`UPDATE vibe_tags SET is_active = false WHERE id = ${tagIds[10]!}`);
    for (const ids of [
      [tagIds[0]!, tagIds[1]!, tagIds[10]!],
      [tagIds[0]!, tagIds[1]!, 32000],
      // Beyond a smallint: refused as unknown, not a server error.
      [tagIds[0]!, tagIds[1]!, 40000],
    ]) {
      await expect(store().putVibes(userId, { vibe_tag_ids: ids })).rejects.toMatchObject({
        code: 'validation',
      });
    }
    await Bun.sleep(100);
    const rows = await admin.db.execute(
      sql`SELECT 1 FROM profile_vibes WHERE user_id = ${userId}::uuid`,
    );
    expect(rows).toHaveLength(0);
  });

  test('one open application (rule 3): a second draft is the first; context is ignored once open', async () => {
    const userId = await member();
    const [a, b] = await Promise.all([
      withMemberTx(database, userId, (tx) => ensureDraft(tx, userId, context)),
      withMemberTx(database, userId, (tx) =>
        ensureDraft(tx, userId, { trigger_surface: 'banner' }),
      ),
    ]);
    expect(a!.id).toBe(b!.id);
    expect([a!.created, b!.created].sort()).toEqual([false, true]);
    const rows = await admin.db.execute<{ trigger_surface: string }>(sql`
      SELECT trigger_surface FROM badge_applications WHERE user_id = ${userId}::uuid`);
    expect(rows).toHaveLength(1);
    expect(await withMemberTx(database, userId, (tx) => ensureDraft(tx, userId))).toMatchObject({
      id: a!.id,
      created: false,
    });
    // No open application and no context: no draft.
    const other = await member();
    expect(await withMemberTx(database, other, (tx) => ensureDraft(tx, other))).toBeNull();
  });

  test('a newer pending action replaces an older one still waiting at the same gate', async () => {
    const userId = await member();
    await withMemberTx(database, userId, (tx) => ensureDraft(tx, userId, context));
    await closeApplication(userId);
    await withMemberTx(database, userId, (tx) =>
      ensureDraft(tx, userId, {
        trigger_surface: 'chat',
        pending_action: { kind: 'open_chat', gate: 'black_badge' },
      }),
    );
    const actions = await admin.db.execute<{ kind: string }>(sql`
      SELECT kind FROM pending_actions WHERE user_id = ${userId}::uuid AND completed_at IS NULL`);
    expect(actions.map((a) => a.kind)).toEqual(['open_chat']);
  });

  test('a pending action sent with an open application is ignored: the first one stays', async () => {
    const userId = await member();
    await withMemberTx(database, userId, (tx) => ensureDraft(tx, userId, context));
    await withMemberTx(database, userId, (tx) =>
      ensureDraft(tx, userId, {
        trigger_surface: 'banner',
        pending_action: { kind: 'open_chat', gate: 'black_badge' },
      }),
    );
    const actions = await admin.db.execute<{ kind: string }>(sql`
      SELECT kind FROM pending_actions WHERE user_id = ${userId}::uuid`);
    expect(actions.map((a) => a.kind)).toEqual(['like']);
    expect((await store().overview(userId)).application).toMatchObject({ trigger_surface: 'like' });
  });

  test('an expired pending action is not shown on B0', async () => {
    const userId = await member();
    await withMemberTx(database, userId, (tx) => ensureDraft(tx, userId, context));
    await admin.db.execute(sql`
      UPDATE pending_actions SET created_at = now() - interval '31 days',
             expires_at = now() - interval '1 day' WHERE user_id = ${userId}::uuid`);
    expect((await store().overview(userId)).pending_action).toBeNull();
  });

  test('a bio of spaces only is no bio: about is not done', async () => {
    const userId = await member('   ');
    await withMemberTx(database, userId, (tx) => ensureDraft(tx, userId, context));
    const view = await withMemberTx(database, userId, (tx) => readApplicationView(tx, userId));
    expect(view!.steps_done).not.toContain('about');
  });

  test('resume after any step: recorded steps stored, derived ones read from state (rule 4)', async () => {
    const userId = await member();
    await withMemberTx(database, userId, async (tx) => {
      await ensureDraft(tx, userId, context);
      await markStepDone(tx, userId, 'phone');
      await markStepDone(tx, userId, 'consent');
      // A derived step asked to be recorded is not stored.
      await markStepDone(tx, userId, 'photo');
    });
    const viewOf = () => withMemberTx(database, userId, (tx) => readApplicationView(tx, userId));
    expect(await viewOf()).toMatchObject({
      steps_done: ['phone', 'consent'],
      current_step: 'photo',
    });
    // A main photo still processing is not accepted; an active one is.
    await mainPhoto(userId, 'processing');
    expect(await withMemberTx(database, userId, (tx) => mainPhotoAccepted(tx, userId))).toBe(false);
    await admin.db.execute(sql`
      UPDATE media_assets SET status = 'active', face_match = 'match', moderation_status = 'approved'
       WHERE user_id = ${userId}::uuid`);
    expect(await withMemberTx(database, userId, (tx) => mainPhotoAccepted(tx, userId))).toBe(true);
    await admin.db.execute(
      sql`UPDATE profiles SET bio = 'Weekend hikes' WHERE user_id = ${userId}::uuid`,
    );
    expect(await viewOf()).toMatchObject({
      steps_done: ['phone', 'consent', 'photo', 'about', 'media'],
      current_step: 'face_check',
    });
    const [stored] = await admin.db.execute<{ steps_done: string; current_step: string }>(sql`
      SELECT steps_done::text AS steps_done, current_step::text AS current_step
        FROM badge_applications WHERE user_id = ${userId}::uuid`);
    expect(stored!.steps_done).toBe('{phone,consent}');
    // No open application: nothing recorded, no view; B0 shows the latest one.
    await closeApplication(userId);
    await withMemberTx(database, userId, (tx) => markStepDone(tx, userId, 'vibe'));
    expect(await viewOf()).toBeNull();
    expect((await store().overview(userId)).application).toMatchObject({ status: 'withdrawn' });
  });

  test('B7 suggestions match the bio against the active tags’ aliases', async () => {
    const userId = await member(`Love tbalias${run}2 and tbalias${run}5!`);
    expect((await store().vibeSuggestions(userId)).vibe_tag_ids).toEqual([tagIds[1]!, tagIds[4]!]);
    const quiet = await member();
    expect((await store().vibeSuggestions(quiet)).vibe_tag_ids).toEqual([]);
  });
});
