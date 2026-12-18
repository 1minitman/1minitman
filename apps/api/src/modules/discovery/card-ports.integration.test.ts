import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import type { VariantSigner } from '../member-profile/infrastructure/variant-signer';
import { databaseAppliedSpecConsent, variantCardPhotoSigner } from './index';

// P-0618 (TRX-403) on PostgreSQL, as app_api: the cards' photo signer signs only an active,
// approved, shown photo of the named member (and nothing without storage), and the consent check
// leaves sensitive keys to shared_spec_keys(), which checks both members' consent in the database
// (no API code reads another member's consent, TRX-252). Every row is synthetic and goes with its
// fixture members.

const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = Boolean(urls.member && urls.owner);

describe.skipIf(!ready)('the cards’ adapters on PostgreSQL (P-0618)', () => {
  let database: Database;
  let owner: postgres.Sql;
  const run = randomUUID().slice(0, 8);
  const users: string[] = [];

  beforeAll(() => {
    database = createDatabase({
      url: urls.member ?? '',
      surface: 'member',
      appEnv: 'local',
      max: 2,
    });
    owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    if (users.length > 0) {
      // consent_records is append-only: its trigger refuses even the cascade.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${users}::uuid[])`;
      });
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  const member = async () => {
    const id = randomUUID();
    users.push(id);
    await owner`INSERT INTO users (id, email, first_name, status)
                VALUES (${id}, ${`cards-${run}-${id.slice(0, 8)}@example.test`}, 'Test', 'active')`;
    // A visible profile, so another member's row security lets them see this member's shown media.
    await owner`INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
                VALUES (${id}, ${`Card${users.length}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    return id;
  };
  /** Each member's next profile slot (2 to 20; `uq_profile_media_slot`), past the main photo's. */
  const slots = new Map<string, number>();
  const nextSlot = (userId: string) => {
    const slot = (slots.get(userId) ?? 1) + 1;
    slots.set(userId, slot);
    return slot;
  };
  /** A photo of `userId`; on the profile unless `onProfile` is false. */
  const photo = async (
    userId: string,
    options: { moderation?: string; hidden?: string | null; onProfile?: boolean } = {},
  ) => {
    const id = randomUUID();
    await owner`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, variants)
      VALUES (${id}, ${userId}, 'photo', ${`u/${userId}/${id}`}, 'image/jpeg', 1000,
              ${(options.moderation ?? 'approved') === 'approved' ? 'active' : 'processing'}, 'match',
              ${options.moderation ?? 'approved'},
              ${owner.json({ review: { key: `u/${userId}/${id}/review.jpg`, mime: 'image/jpeg' } })})`;
    if (options.onProfile !== false) {
      await owner`
        INSERT INTO profile_media (user_id, media_id, kind, position, hidden_reason)
        VALUES (${userId}, ${id}, 'photo', ${nextSlot(userId)}, ${options.hidden ?? null})`;
    }
    return id;
  };
  /** A signer that records what it was asked and signs everything. */
  const recordingSigner = () => {
    const asked: unknown[] = [];
    const signer: VariantSigner = {
      sign: (input) => {
        asked.push(input);
        return Promise.resolve({
          url: 'https://media.test/signed',
          mime_type: 'image/jpeg',
          expires_at: '2026-12-17T10:05:00.000Z',
        });
      },
    } as VariantSigner;
    return { signer, asked };
  };

  test('a shown, approved, active photo of the member signs for a member to read', async () => {
    const ada = await member();
    const media = await photo(ada);
    const { signer, asked } = recordingSigner();
    expect(
      await variantCardPhotoSigner(database, signer).sign({ userId: ada, mediaId: media }),
    ).toEqual({
      url: 'https://media.test/signed',
      expiresAt: '2026-12-17T10:05:00.000Z',
    });
    expect(asked).toEqual([
      {
        variants: { review: { key: `u/${ada}/${media}/review.jpg`, mime: 'image/jpeg' } },
        userId: ada,
        mediaId: media,
        audience: 'member',
      },
    ]);
  });

  test('nothing signs without storage, for a hidden or unapproved photo, or for another member', async () => {
    const ada = await member();
    const bo = await member();
    const shown = await photo(ada);
    const hidden = await photo(ada, { hidden: 'member' });
    const pending = await photo(ada, { moderation: 'pending' });
    const offProfile = await photo(ada, { onProfile: false });
    const { signer, asked } = recordingSigner();
    const cards = variantCardPhotoSigner(database, signer);
    expect(
      await variantCardPhotoSigner(database, undefined).sign({ userId: ada, mediaId: shown }),
    ).toBeNull();
    expect(await cards.sign({ userId: ada, mediaId: hidden })).toBeNull();
    expect(await cards.sign({ userId: ada, mediaId: pending })).toBeNull();
    expect(await cards.sign({ userId: ada, mediaId: offProfile })).toBeNull();
    // Ada's photo asked for as Bo's: Bo's row security does let him see Ada's shown photo, but it
    // is not his, so nothing.
    expect(await cards.sign({ userId: bo, mediaId: shown })).toBeNull();
    expect(asked).toEqual([]);
  });

  test('a voice note on a removed prompt answer does not sign', async () => {
    const ada = await member();
    const voice = randomUUID();
    await owner`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, duration_ms,
                                status, moderation_status, variants)
      VALUES (${voice}, ${ada}, 'voice_prompt', ${`u/${ada}/${voice}`}, 'audio/ogg', 1000, 5000,
              'active', 'approved',
              ${owner.json({ review: { key: `u/${ada}/${voice}/review.ogg`, mime: 'audio/ogg' } })})`;
    await owner`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms,
                                  moderation_status, removed_at)
      VALUES (${ada}, (SELECT id FROM prompts ORDER BY sort LIMIT 1), 1, 'voice', ${voice}, 5000,
              'approved', now())`;
    const { signer, asked } = recordingSigner();
    expect(
      await variantCardPhotoSigner(database, signer).sign({ userId: ada, mediaId: voice }),
    ).toBeNull();
    expect(asked).toEqual([]);
  });

  test('consent: the port defers to shared_spec_keys(), naming no sensitive set (TRX-252)', async () => {
    const consent = databaseAppliedSpecConsent();
    expect((await consent.sensitiveSets()).size).toBe(0);
    expect(await consent.hasConsent(randomUUID(), 'faith')).toBe(false);
  });
});
