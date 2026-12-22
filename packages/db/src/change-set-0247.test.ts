import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx } from './transactions';

// Proves migration 0247_chat_media_variants_duration.sql (P-0862, TRX-636, GAP-MOD08-67) on a real
// database: chat_media_variants() answers a fourth column, duration_ms, the asset's length for a
// voice note and NULL for an image; the function is still the member API's only, PUBLIC has no
// EXECUTE. Its visibility rules are unchanged from 0230 and are proven against the replaced
// function by change-set-0230.test.ts (participant, hidden, deleted message, owner, status,
// moderation, kind, block, intro session, guard). Fixtures go in through the worker login.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('0247 · chat_media_variants with duration_ms (GAP-MOD08-67)', () => {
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
    const id = (
      await one(
        worker.db.execute<{ id: string }>(sql`
          INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
          VALUES (${`p0862-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG', 'SUPER',
                  true, now())
          RETURNING id::text AS id`),
      )
    ).id;
    made.push(id);
    return id;
  };
  const asset = async (owner: string, kind: 'chat_image' | 'chat_voice') => {
    const id = randomUUID();
    const voice = kind === 'chat_voice';
    await worker.db.execute(sql`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                moderation_status, duration_ms, variants)
      VALUES (${id}::uuid, ${owner}::uuid, ${kind}::media_kind_t, ${`q/${owner}/${id}`},
              ${voice ? 'audio/mp4' : 'image/jpeg'}, 100, 'active', 'approved',
              ${voice ? 4200 : 900}, ${JSON.stringify({ review: { key: `u/${owner}/${id}/r.bin`, mime: 'image/jpeg' } })}::jsonb)`);
    return id;
  };

  test('a voice note answers its duration and an image NULL, to the other participant', async () => {
    const [ada, ben] = [await newMember(), await newMember()];
    const [a, b] = ada < ben ? [ada, ben] : [ben, ada];
    const conv = (
      await one(
        worker.db.execute<{ id: string }>(sql`
          INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${a}::uuid, ${b}::uuid)
          RETURNING id::text AS id`),
      )
    ).id;
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${conv}::uuid, ${a}::uuid), (${conv}::uuid, ${b}::uuid)`);
    const image = await asset(ada, 'chat_image');
    const note = await asset(ada, 'chat_voice');
    for (const media of [image, note]) {
      const m = await one(
        worker.db.execute<{ id: string; at: string }>(sql`
          INSERT INTO messages (conversation_id, sender_id, kind)
          VALUES (${conv}::uuid, ${ada}::uuid, 'image')
          RETURNING id::text AS id, created_at::text AS at`),
      );
      await worker.db.execute(sql`
        INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
        VALUES (${conv}::uuid, ${m.id}::uuid, ${m.at}::timestamptz, ${media}::uuid)`);
    }
    const rows = await withMemberTx(member, ben, (tx) =>
      tx.execute<{ media_id: string; duration_ms: number | null }>(sql`
        SELECT media_id::text AS media_id, duration_ms
          FROM chat_media_variants(${ben}::uuid, ${`{${image},${note}}`}::uuid[])`),
    );
    // An image's stored length (900 here) is never answered: the column is a voice note's only.
    expect(Object.fromEntries(rows.map((r) => [r.media_id, r.duration_ms]))).toEqual({
      [image]: null,
      [note]: 4200,
    });
  });

  test('the return shape, and EXECUTE for the member API only', async () => {
    const [shape] = await worker.db.execute<{ args: string; result: string }>(sql`
      SELECT pg_get_function_identity_arguments(p.oid) AS args,
             pg_get_function_result(p.oid) AS result
        FROM pg_proc p WHERE p.proname = 'chat_media_variants'`);
    expect(shape).toEqual({
      args: 'p_member uuid, p_media uuid[]',
      result: 'TABLE(media_id uuid, user_id uuid, variants jsonb, duration_ms integer)',
    });
    const [grants] = await worker.db.execute<Record<string, boolean>>(sql`
      SELECT has_function_privilege('app_api', 'chat_media_variants(uuid, uuid[])', 'EXECUTE') AS api,
             has_function_privilege('app_worker', 'chat_media_variants(uuid, uuid[])', 'EXECUTE') AS worker,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname = 'chat_media_variants' AND x.grantee = 0) AS public`);
    expect({ ...grants }).toEqual({ api: true, worker: false, public: false });
  });
});
