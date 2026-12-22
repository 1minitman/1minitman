import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx } from './transactions';

// Proves migration 0230_chat_media_variants.sql (P-0809, TRX-584, GAP-MOD08-55) on a real
// database: chat_media_variants() answers the renditions of a chat attachment or intro voice note
// only to a member who may see it. That means a participant who has not hidden the conversation,
// for a live message its owner sent, or a member of the intro session, for its owner's voice note.
// The asset must be a messaging kind, active, approved and not deleted, and is never answered
// across a block. Calls run as the member API with the member context; fixtures and reads use the
// worker login. Every member is synthetic and made here.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('0230 · chat_media_variants (GAP-MOD08-55)', () => {
  let member: Database;
  let worker: Database;
  const made: string[] = [];

  beforeAll(() => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    if (made.length > 0) {
      await withSharedTablesLock(async () => {
        await worker.db.execute(sql`DELETE FROM reaction_history
                                     WHERE actor_id IN ${made} OR target_id IN ${made}`);
        await worker.db.execute(sql`DELETE FROM blocks
                                     WHERE blocker_id IN ${made} OR blocked_id IN ${made}`);
        await worker.db.execute(sql`DELETE FROM conversations
                                     WHERE user_a IN ${made} OR user_b IN ${made}`);
        await worker.db.execute(sql`DELETE FROM media_assets WHERE user_id IN ${made}`);
        await worker.db.execute(sql`DELETE FROM users WHERE id IN ${made}`);
      }, urls.worker);
    }
    await member.close();
    await worker.close();
  });

  const one = async <T>(query: Promise<T[]>) => (await query)[0]!;

  const newMember = async () => {
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`p0809-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG',
              'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Cm${made.length}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    made.push(row!.id);
    return row!.id;
  };

  type Asset = {
    kind?: 'chat_image' | 'chat_voice' | 'voice_intro' | 'photo';
    status?: string;
    moderation?: string;
    deleted?: boolean;
  };
  /** One of the owner's media with a `review` rendition in the variants layout. */
  const asset = async (owner: string, opts: Asset = {}) => {
    const id = randomUUID();
    const kind = opts.kind ?? 'chat_image';
    const voice = kind === 'chat_voice' || kind === 'voice_intro';
    const variants = {
      review: { key: `u/${owner}/${id}/review.bin`, mime: voice ? 'audio/ogg' : 'image/jpeg' },
    };
    await worker.db.execute(sql`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                moderation_status, duration_ms, variants, deleted_at, face_match)
      VALUES (${id}::uuid, ${owner}::uuid, ${kind}::media_kind_t, ${`q/${owner}/${id}`},
              ${voice ? 'audio/mp4' : 'image/jpeg'}, 100,
              ${opts.status ?? 'active'}::media_status_t,
              ${opts.moderation ?? 'approved'}::moderation_status_t, ${voice ? 4000 : null},
              ${JSON.stringify(variants)}::jsonb, ${opts.deleted ? sql`now()` : null},
              ${kind === 'photo' ? 'not_required' : 'pending'}::face_match_t)`);
    return id;
  };

  /** A live direct conversation of the two, both participants. */
  const conversation = async (x: string, y: string) => {
    const [a, b] = x < y ? [x, y] : [y, x];
    const c = await one(
      worker.db.execute<{ id: string }>(sql`
        INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${a}::uuid, ${b}::uuid)
        RETURNING id::text AS id`),
    );
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${c.id}::uuid, ${a}::uuid), (${c.id}::uuid, ${b}::uuid)`);
    return c.id;
  };

  /** A message from `sender` carrying `media`; deleted when asked. */
  const attach = async (conv: string, sender: string, media: string, deleted = false) => {
    const m = await one(
      worker.db.execute<{ id: string; at: string }>(sql`
        INSERT INTO messages (conversation_id, sender_id, kind, deleted_at)
        VALUES (${conv}::uuid, ${sender}::uuid, 'image', ${deleted ? sql`now()` : null})
        RETURNING id::text AS id, created_at::text AS at`),
    );
    await worker.db.execute(sql`
      INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
      VALUES (${conv}::uuid, ${m.id}::uuid, ${m.at}::timestamptz, ${media}::uuid)`);
  };

  /** What the function answers to `caller`, as `{ media: owner }`. */
  const seen = (caller: string, media: string[]) =>
    withMemberTx(member, caller, (tx) =>
      tx.execute<{ media_id: string; user_id: string; variants: { review: { key: string } } }>(sql`
        SELECT media_id::text, user_id::text, variants
          FROM chat_media_variants(${caller}::uuid, ${`{${media.join(',')}}`}::uuid[])`),
    ).then((rows) => Object.fromEntries(rows.map((r) => [r.media_id, r.user_id])));

  const block = (blocker: string, blocked: string) =>
    worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocker}::uuid, ${blocked}::uuid, 'chat_actions')`);

  test('both participants see a live attachment sent by its owner, with its renditions; an outsider sees nothing', async () => {
    const [ada, ben, eve] = [await newMember(), await newMember(), await newMember()];
    const conv = await conversation(ada, ben);
    const image = await asset(ada);
    const note = await asset(ben, { kind: 'chat_voice' });
    await attach(conv, ada, image);
    await attach(conv, ben, note);
    expect(await seen(ben, [image, note])).toEqual({ [image]: ada, [note]: ben });
    expect(await seen(ada, [image, note])).toEqual({ [image]: ada, [note]: ben });
    const [row] = await withMemberTx(member, ben, (tx) =>
      tx.execute<{ variants: { review: { key: string } } }>(sql`
        SELECT variants FROM chat_media_variants(${ben}::uuid, ${`{${image}}`}::uuid[])`),
    );
    expect(row!.variants.review.key).toBe(`u/${ada}/${image}/review.bin`);
    expect(await seen(eve, [image, note])).toEqual({});
  });

  test('a participant who hid the conversation, a deleted message, or a message sent by someone other than the asset’s owner answers nothing', async () => {
    const [ada, ben] = [await newMember(), await newMember()];
    const conv = await conversation(ada, ben);
    const live = await asset(ada);
    const gone = await asset(ada);
    const borrowed = await asset(ada);
    await attach(conv, ada, live);
    await attach(conv, ada, gone, true);
    // Ben attaches Ada's id: never a way to read her media.
    await attach(conv, ben, borrowed);
    expect(await seen(ben, [live, gone, borrowed])).toEqual({ [live]: ada });
    await worker.db.execute(sql`
      UPDATE conversation_participants SET hidden_at = now()
       WHERE conversation_id = ${conv}::uuid AND user_id = ${ben}::uuid`);
    expect(await seen(ben, [live])).toEqual({});
    expect(await seen(ada, [live])).toEqual({ [live]: ada });
  });

  test('only an active, approved, undeleted messaging kind is answered', async () => {
    const [ada, ben] = [await newMember(), await newMember()];
    const conv = await conversation(ada, ben);
    const ok = await asset(ada);
    const processing = await asset(ada, { status: 'processing' });
    const pending = await asset(ada, { moderation: 'pending' });
    const rejected = await asset(ada, { moderation: 'rejected' });
    const deleted = await asset(ada, { deleted: true });
    const photo = await asset(ada, { kind: 'photo' });
    for (const id of [ok, processing, pending, rejected, deleted, photo])
      await attach(conv, ada, id);
    expect(await seen(ben, [ok, processing, pending, rejected, deleted, photo])).toEqual({
      [ok]: ada,
    });
  });

  test('never across a block, either way; the blocker still sees their own media', async () => {
    const [ada, ben, cy] = [await newMember(), await newMember(), await newMember()];
    const one1 = await conversation(ada, ben);
    const two = await conversation(ada, cy);
    const toBen = await asset(ada);
    const fromBen = await asset(ben);
    const toCy = await asset(ada);
    await attach(one1, ada, toBen);
    await attach(one1, ben, fromBen);
    await attach(two, ada, toCy);
    await block(ada, ben);
    expect(await seen(ben, [toBen])).toEqual({});
    expect(await seen(ada, [fromBen, toBen])).toEqual({ [toBen]: ada });
    await block(cy, ada);
    expect(await seen(cy, [toCy])).toEqual({});
  });

  test('an intro voice note is answered to the other member of its session only, never across a block', async () => {
    const [x, y, eve] = [await newMember(), await newMember(), await newMember()];
    const [a, b] = x < y ? [x, y] : [y, x];
    await worker.db.execute(
      sql`SELECT * FROM record_reaction(${a}::uuid, ${b}::uuid, 'like', ${randomUUID()})`,
    );
    const session = await one(
      worker.db.execute<{ id: string }>(sql`
        SELECT o_intro_session_id::text AS id
          FROM record_reaction(${b}::uuid, ${a}::uuid, 'like', ${randomUUID()})`),
    );
    const note = await asset(a, { kind: 'voice_intro' });
    const unsent = await asset(a, { kind: 'voice_intro' });
    await worker.db.execute(sql`
      INSERT INTO intro_messages (intro_session_id, sender_id, kind, media_id, duration_ms)
      VALUES (${session.id}::uuid, ${a}::uuid, 'voice', ${note}::uuid, 4000)`);
    expect(await seen(b, [note, unsent])).toEqual({ [note]: a });
    expect(await seen(a, [note])).toEqual({ [note]: a });
    expect(await seen(eve, [note])).toEqual({});
    await block(b, a);
    expect(await seen(b, [note])).toEqual({});
  });

  test('the 0007 actor guard refuses another member’s id; EXECUTE is the member API’s only', async () => {
    const [ada, ben] = [await newMember(), await newMember()];
    const refused = await withMemberTx(member, ada, (tx) =>
      tx.execute(sql`SELECT * FROM chat_media_variants(${ben}::uuid, '{}'::uuid[])`),
    ).then(
      () => null,
      (error: { cause?: { code?: string; message?: string } }) =>
        `${error.cause?.code} ${error.cause?.message}`,
    );
    expect(refused).toBe('42501 actor mismatch');
    const grants = await one(
      worker.db.execute<{ api: boolean; worker: boolean; public: boolean }>(sql`
        SELECT has_function_privilege('app_api', 'chat_media_variants(uuid, uuid[])', 'EXECUTE') AS api,
               has_function_privilege('app_worker', 'chat_media_variants(uuid, uuid[])', 'EXECUTE') AS worker,
               EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                        WHERE p.proname = 'chat_media_variants' AND x.grantee = 0) AS public`),
    );
    expect(grants).toEqual({ api: true, worker: false, public: false });
  });
});
