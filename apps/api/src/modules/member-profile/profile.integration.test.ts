import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, strengthPlanOfRole, withMemberTx, type Database } from '@1minitman/db';
import { createEntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import {
  createAbuseRuleEvaluator,
  postgresAbuseHitRecorder,
  postgresAbuseRuleSource,
} from '../member-identity';
import { postgresEntitlementSource } from '../member-identity/infrastructure/account-repository';
import { createProfileService, type ProfileService } from './application/profile';
import { postgresProfileStore } from './infrastructure/profile-store';

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)('the member profile on PostgreSQL (MOD-04-API-01)', () => {
  let database: Database;
  let admin: Database;
  let service: ProfileService;

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    service = createProfileService({
      store: postgresProfileStore(database),
      entitlements: createEntitlementResolver({ source: postgresEntitlementSource(database) }),
      abuse: createAbuseRuleEvaluator({
        source: postgresAbuseRuleSource(database),
        hits: postgresAbuseHitRecorder(database),
        logger: createLogger('error'),
      }),
    });
  });
  afterAll(async () => {
    await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`profile.${run}.%`}`);
    await database.close();
    await admin.close();
  });

  let n = 0;
  const newMember = async (withProfile = true) => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`profile.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    const id = row!.id;
    if (withProfile) {
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${id}::uuid, ${`Syn${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    }
    return id;
  };
  const problemOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ProblemError) return error;
      throw error;
    }
    throw new Error('expected a problem');
  };
  const stored = async (id: string) => {
    const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT bio, version, profile_strength,
             COALESCE((SELECT array_agg(language_code ORDER BY position) FROM profile_languages
                        WHERE user_id = ${id}::uuid), '{}') AS languages
        FROM profiles WHERE user_id = ${id}::uuid`);
    return row!;
  };

  let media = 0;
  /** An approved, active photo in a slot; `hidden` sets the slot's hidden reason. */
  const addPhoto = async (memberId: string, position: number, hidden: string | null = null) => {
    media += 1;
    const [asset] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${memberId}::uuid, 'photo', ${`test/${run}/${media}.jpg`}, 'image/jpeg', 1000,
              'active', 'match', 'approved')
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason)
      VALUES (${memberId}::uuid, ${asset!.id}::uuid, 'photo', ${position}, ${position === 1 && hidden === null},
              ${hidden})`);
    return asset!.id;
  };
  const inputs = (memberId: string, premiumSections: boolean) =>
    postgresProfileStore(database).inTransaction(memberId, (tx) =>
      tx.strengthInputs({ photosMax: 3, premiumSections }),
    );

  test('readOwn: the profile, empty media and prompts, and upgrade progress by flow', async () => {
    const id = await newMember();
    await admin.db.execute(sql`
      INSERT INTO upgrade_progress (user_id, flow, step) VALUES (${id}::uuid, 'premium', 'lifestyle')`);
    const own = await service.readOwn(id);
    expect(own.profile).toMatchObject({
      nickname: `Syn${n}`,
      intention: 'long_term',
      version: 1,
      languages: [],
    });
    expect(own.profile?.strength_hint).toEqual(['photos', 'bio']);
    expect(own.media).toEqual([]);
    expect(own.prompts).toEqual({ count: 0, positions: [] });
    expect(own.upgrade_progress).toEqual({ premium: ['lifestyle'], gold: [] });
  });

  test('a member with no profile row reads profile null', async () => {
    expect((await service.readOwn(await newMember(false))).profile).toBeNull();
  });

  test('update writes the columns and languages in order, moves the version on and stores strength (rule 1)', async () => {
    const id = await newMember();
    const profile = await service.update(id, 1, {
      bio: 'Love jollof and long walks',
      height_cm: 170,
      relationship_history: 'never_married',
      languages: ['yo', 'en'],
    });
    expect(profile).toMatchObject({ version: 2, languages: ['yo', 'en'], height_cm: 170 });
    // bio 15 + languages 5 + specs 0 = 20 (no photos, prompts or vibes)
    expect(await stored(id)).toEqual({
      bio: 'Love jollof and long walks',
      version: 2,
      profile_strength: 20,
      languages: ['yo', 'en'],
    });
    expect(profile.profile_strength).toBe(20);
  });

  test('P-0877: setting a job title completes P2 (premium career); other fields do not', async () => {
    const stepsOf = async (member: string) =>
      (
        await admin.db.execute<{ step: string }>(sql`
          SELECT flow::text || ':' || step AS step FROM upgrade_progress
           WHERE user_id = ${member}::uuid`)
      ).map((row) => row.step);
    const id = await newMember();
    await service.update(id, 1, { bio: 'Love jollof and long walks' });
    expect(await stepsOf(id)).toEqual([]);
    await service.update(id, 2, { job_title: 'Engineer' });
    expect(await stepsOf(id)).toEqual(['premium:career']);
  });

  test('a stale version is 412 and changes nothing', async () => {
    const id = await newMember();
    await service.update(id, 1, { bio: 'First' });
    const problem = await problemOf(service.update(id, 1, { bio: 'Second' }));
    expect(problem.code).toBe('precondition_failed');
    expect((await stored(id)).bio).toBe('First');
  });

  test('the seeded contact-details rule refuses a phone number in the bio and an @handle in the job title (rule 3)', async () => {
    const id = await newMember();
    for (const change of [
      { bio: 'call me on 0803 123 4567' },
      { job_title: 'find me @someone_here' },
    ]) {
      const problem = await problemOf(service.update(id, 1, change));
      expect(problem.code).toBe('validation');
    }
    expect((await stored(id)).version).toBe(1);
  });

  test('unknown languages and industries are 422; at most 6 languages hold in the table', async () => {
    const id = await newMember();
    expect((await problemOf(service.update(id, 1, { languages: ['en', 'zz'] }))).code).toBe(
      'validation',
    );
    expect((await problemOf(service.update(id, 1, { industry_id: 32000 }))).code).toBe(
      'validation',
    );
    const six = ['en', 'pcm', 'fr', 'yo', 'ig', 'ha'];
    expect((await service.update(id, 1, { languages: six })).languages).toEqual(six);
    expect((await service.update(id, 2, { languages: [] })).languages).toEqual([]);
  });

  test("media slots are the member's own only, and photos count for strength only while visible", async () => {
    const id = await newMember();
    const other = await newMember();
    const own = await addPhoto(id, 1);
    await addPhoto(id, 2, 'pending_upgrade');
    await addPhoto(other, 1);
    const slots = (await service.readOwn(id)).media;
    expect(slots.map((slot) => slot.position)).toEqual([1, 2]);
    expect(slots[0]).toMatchObject({
      media_id: own,
      is_main: true,
      status: 'active',
      hidden_reason: null,
    });
    expect(slots[1]).toMatchObject({ hidden_reason: 'pending_upgrade' });
    expect((await service.readOwn(other)).media).toHaveLength(1);
    // The hidden photo and the other member's photo do not count.
    expect((await inputs(id, false)).approvedPhotos).toBe(1);
  });

  test('premium-only option sets count towards specs only with profile.premium_sections', async () => {
    const id = await newMember();
    const [premiumSet] = await admin.db.execute<{ set_key: string; option_id: number }>(sql`
      SELECT s.key AS set_key, min(o.id)::int AS option_id FROM option_sets s
        JOIN options o ON o.set_key = s.key
       WHERE s.in_profile AND s.premium_only GROUP BY s.key ORDER BY s.key LIMIT 1`);
    await admin.db.execute(sql`
      INSERT INTO profile_answers (user_id, option_id, set_key)
      VALUES (${id}::uuid, ${premiumSet!.option_id}, ${premiumSet!.set_key})`);
    const free = await inputs(id, false);
    const premium = await inputs(id, true);
    expect(free.answeredSpecSets).toBe(0);
    expect(premium.answeredSpecSets).toBe(1);
    expect(premium.openSpecSets).toBeGreaterThan(free.openSpecSets);
  });

  test("strengthPlanOfRole reads the plan facts from the member's role (the worker's path)", async () => {
    const id = await newMember();
    expect(await withMemberTx(database, id, (tx) => strengthPlanOfRole(tx, id))).toEqual({
      photosMax: 1,
      premiumSections: false,
    });
  });

  test('a member with no profile row is 404', async () => {
    expect((await problemOf(service.update(await newMember(false), 1, { bio: 'Hi' }))).code).toBe(
      'not_found',
    );
  });
});
