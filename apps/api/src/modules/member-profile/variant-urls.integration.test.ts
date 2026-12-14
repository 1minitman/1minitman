import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { createVariantSigner } from './infrastructure/variant-signer';
import { postgresMediaStore } from './infrastructure/media-store';
import { postgresProfileStore } from './infrastructure/profile-store';

// The member's own slots carry signed GETs of their processed renditions (P-0407, TRX-219): read
// as the member, under row-level security, from `media_assets.variants`.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)('signed slot URLs on PostgreSQL (P-0407)', () => {
  let database: Database;
  let admin: Database;
  const signed: { bucket: string; key: string; type?: string }[] = [];
  const storage = {
    presignDownload: (
      ref: { bucket: string; key: string },
      options: { expiresInSeconds?: number; responseContentType?: string } = {},
    ) => {
      signed.push({ bucket: ref.bucket, key: ref.key, type: options.responseContentType });
      return { url: `https://store.test/${ref.key}`, expiresAt: new Date('2026-12-12T10:05:00Z') };
    },
  };
  const signer = createVariantSigner({ storage, ttlSeconds: () => Promise.resolve(300) });

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
  });
  afterAll(async () => {
    await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`urls.${run}.%`}`);
    await database.close();
    await admin.close();
  });

  test('a processed slot is signed in the variants bucket; one still processing has no URL', async () => {
    const [user] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`urls.${run}.1@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    const userId = user!.id;
    await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${userId}::uuid, 'Urls', DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    const media = async (position: number, processed: boolean) => {
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                  face_match, moderation_status)
        VALUES (${userId}::uuid, 'photo', ${`q/${run}/${position}`}, 'image/jpeg', 100,
                ${processed ? 'active' : 'processing'}, ${processed ? 'match' : 'pending'},
                ${processed ? 'approved' : 'pending'})
        RETURNING id::text AS id`);
      const id = row!.id;
      if (processed) {
        await admin.db.execute(sql`
          UPDATE media_assets
             SET variants = ${JSON.stringify({ review: { key: `u/${userId}/${id}/original.jpg`, mime: 'image/jpeg' } })}::jsonb
           WHERE id = ${id}::uuid`);
      }
      await admin.db.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        VALUES (${userId}::uuid, ${id}::uuid, 'photo', ${position}, ${position === 1})`);
      return id;
    };
    const done = await media(1, true);
    await media(2, false);
    for (const slots of [
      await postgresProfileStore(database, { signer }).inTransaction(userId, (tx) =>
        tx.mediaSlots(),
      ),
      await postgresMediaStore(database, { signer }).inTransaction(userId, (tx) => tx.slots()),
    ]) {
      expect(slots.map((slot) => [slot.position, slot.url, slot.url_expires_at])).toEqual([
        [1, `https://store.test/u/${userId}/${done}/original.jpg`, '2026-12-12T10:05:00.000Z'],
        [2, null, null],
      ]);
    }
    expect(signed.every((call) => call.bucket === 'variants' && call.type === 'image/jpeg')).toBe(
      true,
    );
    // Without a signer (no storage), no slot carries a URL.
    const plain = await postgresProfileStore(database).inTransaction(userId, (tx) =>
      tx.mediaSlots(),
    );
    expect(plain.map((slot) => slot.url)).toEqual([null, null]);
  });
});
