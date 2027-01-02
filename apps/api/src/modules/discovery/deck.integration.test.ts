import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import { createDeck } from './application/deck';
import type { DeckCache } from './application/deck-ports';
import type { CachedDeck, DeckCandidate } from './domain/deck';
import { postgresDeckReader } from './infrastructure/deck-reader';
import { visibleToViewer } from './infrastructure/visibility';

// MOD-07-API-02 (P-0428) on PostgreSQL: the deck reader (cards with approved, active main photos
// only, Invisible, the viewer's filters, real scarcity counts, markets and the waitlist, the bands
// from migration 0066) and the shared visibility fragment (self, hidden, not active, blocked
// either way, hidden by the viewer). Counts over shared tables are asserted as changes.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);
// P-1155: one spot in the Southern Ocean for the run, so cached pages pass the deck's own rules.
const HERE = `SRID=4326;POINT(${-170 + Math.random() * 340} ${-55 - Math.random() * 5})`;

describe.skipIf(!memberUrl || !adminUrl)(
  'the deck reader and visibility on PostgreSQL (MOD-07-API-02)',
  () => {
    let database: Database;
    let admin: Database;
    const members: string[] = [];
    const cities: number[] = [];
    const waitlist: string[] = [];

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    });
    afterAll(async () => {
      await withSharedTablesLock(
        () =>
          admin.db.transaction(async (tx) => {
            if (waitlist.length > 0)
              await tx.execute(sql`DELETE FROM waitlist_entries WHERE id IN ${waitlist}`);
            if (members.length > 0) await tx.execute(sql`DELETE FROM users WHERE id IN ${members}`);
            if (cities.length > 0) await tx.execute(sql`DELETE FROM cities WHERE id IN ${cities}`);
          }),
        adminUrl!,
      );
      await database.close();
      await admin.close();
    });

    const reader = () => postgresDeckReader(database, () => Promise.resolve('2026-12-12'));
    let n = 0;
    const newMember = async (
      options: {
        status?: string;
        verified?: boolean;
        city?: number | null;
        country?: string;
        role?: string;
        incognito?: boolean;
      } = {},
    ) => {
      n += 1;
      const verified = options.verified ?? true;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country, is_verified, verified_at, role)
      VALUES (${`deck.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${options.status ?? 'active'}::account_status_t, 10,
              ${options.country ?? 'NG'}, ${verified}, ${verified ? sql`now()` : null},
              ${options.role ?? 'BASIC'}::member_role_t)
      RETURNING id::text AS id`);
      const id = row!.id;
      members.push(id);
      await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id, incognito, location)
      VALUES (${id}::uuid, ${`Dk${n}x`}, current_date - interval '30 years 2 days', 'woman', 'both', 'long_term',
              ${options.city ?? null}, ${options.incognito ?? false}, ${HERE}::geography)`);
      return id;
    };
    const photo = async (memberId: string, status: string, moderation: string) => {
      const [asset] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match, moderation_status)
      VALUES (${memberId}::uuid, 'photo', ${`u/${memberId}/${crypto.randomUUID()}`}, 'image/jpeg', 3,
              ${status}::media_status_t, 'not_required', ${moderation}::moderation_status_t)
      RETURNING id::text AS id`);
      await admin.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${memberId}::uuid, ${asset!.id}::uuid, 'photo', 1, true)`);
      return asset!.id;
    };
    const newCity = async (country: string, market: string | null) => {
      const [row] = await admin.db.execute<{ id: number }>(sql`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
      VALUES (${country}, ${`Deck ${run}`}, ${`deck-${run}-${cities.length}`},
              ST_SetSRID(ST_MakePoint(3.4, 6.5), 4326)::geography, 'Africa/Lagos', ${market})
      RETURNING id`);
      cities.push(Number(row!.id));
      return Number(row!.id);
    };

    test('cards: the main photo only when approved and active; Invisible flagged; age from the birth date', async () => {
      const viewer = await newMember();
      const ok = await newMember();
      const pending = await newMember();
      const okPhoto = await photo(ok, 'active', 'approved');
      await photo(pending, 'processing', 'pending');
      await admin.db.execute(
        sql`UPDATE profiles SET presence_pref = 'invisible' WHERE user_id = ${pending}::uuid`,
      );
      const rows = await reader().cards(viewer, [ok, pending], 'for_you');
      const byId = new Map(rows.map((row) => [row.userId, row]));
      expect(byId.get(ok)).toMatchObject({
        nickname: `Dk${n - 1}x`,
        age: 30,
        isVerified: true,
        mainPhotoMediaId: okPhoto,
        invisible: false,
      });
      expect(byId.get(pending)).toMatchObject({ mainPhotoMediaId: null, invisible: true });
      expect(await reader().cards(viewer, [], 'for_you')).toEqual([]);
    });

    test('cards follow profiles_read: a hidden or blocked member’s row is not returned', async () => {
      const viewer = await newMember();
      const hidden = await newMember();
      const blocker = await newMember();
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'member_break' WHERE user_id = ${hidden}::uuid`,
      );
      await admin.db.execute(
        sql`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}::uuid, ${viewer}::uuid, 'spec_profile')`,
      );
      expect(await reader().cards(viewer, [hidden, blocker], 'for_you')).toEqual([]);
    });

    test('P-1441 (TRX-1216): a cached card of a member now paused is dropped; the viewer’s own pause is read', async () => {
      const viewer = await newMember();
      const paused = await newMember();
      const plain = await newMember();
      await admin.db.execute(
        sql`UPDATE profiles SET paused_at = now() WHERE user_id = ${paused}::uuid`,
      );
      expect(
        (await reader().cards(viewer, [paused, plain], 'for_you')).map((row) => row.userId),
      ).toEqual([plain]);
      expect(await reader().paused(paused)).toBe(true);
      expect(await reader().paused(viewer)).toBe(false);
    });

    test('P-1034: a cached card of a member now Incognito (Gold) who has not liked the viewer is dropped', async () => {
      const viewer = await newMember();
      const hidden = await newMember({ role: 'SUPER', incognito: true });
      const liker = await newMember({ role: 'SUPER', incognito: true });
      const lapsed = await newMember({ role: 'CLASSIC', incognito: true });
      const plain = await newMember();
      await admin.db.execute(sql`
        INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
        VALUES (${liker}::uuid, ${viewer}::uuid, 'like', ${crypto.randomUUID()}::uuid)`);
      const ids = (await reader().cards(viewer, [hidden, liker, lapsed, plain], 'for_you'))
        .map((row) => row.userId)
        .sort();
      expect(ids).toEqual([liker, lapsed, plain].sort());
    });

    test('a cached page: a candidate banned, and one the viewer hid, since the cache was built are dropped', async () => {
      const viewer = await newMember();
      const pool = [];
      for (let i = 0; i < 13; i += 1) pool.push(await newMember());
      const ranked: DeckCandidate[] = pool.map((userId, i) => ({
        userId,
        spotlight: false,
        sharedSpecs: [],
        lastActive: 'today',
        distanceBand: String(i),
      }));
      const store = new Map<string, CachedDeck>();
      const cache: DeckCache = {
        get: (_m, tab) => Promise.resolve(store.get(tab) ?? null),
        set: (_m, tab, deck) => (
          store.set(tab, { ...deck, candidates: [...deck.candidates] }),
          Promise.resolve()
        ),
        // P-1183: the remainder only over the list it was read from.
        keep: (_m, tab, deck) => {
          const current = store.get(tab)?.stamp === deck.stamp;
          if (current) store.set(tab, { ...deck, candidates: [...deck.candidates] });
          return Promise.resolve(current);
        },
      };
      const served = new Set<string>();
      const deck = createDeck({
        // The source keeps answering the list it cached: the reader alone must drop the two.
        candidates: { candidates: () => Promise.resolve(ranked) },
        cache,
        served: {
          has: (_m, target) => Promise.resolve(served.has(target)),
          which: (_m, targets) => Promise.resolve(new Set(targets.filter((t) => served.has(t)))),
          add: (_m, targets) => (targets.forEach((t) => served.add(t)), Promise.resolve()),
        },
        reader: reader(),
        consent: {
          sensitiveSets: () => Promise.resolve(new Map()),
          hasConsent: () => Promise.resolve(false),
        },
        signer: { sign: () => Promise.resolve(null) },
        presence: { present: () => Promise.resolve(new Set<string>()) },
        restriction: { restrictedFrom: () => Promise.resolve(false) },
        entitlements: { international: () => Promise.resolve(false) },
        quota: {
          remaining: () => Promise.resolve({ used: 0, limit: 25, remaining: 25 }),
          outstanding: () => Promise.resolve(0),
          capProblem: () => Promise.resolve({}),
        },
      });
      const ids = async () =>
        ((await deck.deck(viewer, 'for_you')) as { cards: { user_id: string }[] }).cards.map(
          (card) => card.user_id,
        );
      expect(await ids()).toEqual(pool.slice(0, 10));
      const [banned, hidden, kept] = pool.slice(10);
      await admin.db.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${banned}::uuid`);
      await admin.db.execute(
        sql`INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${viewer}::uuid, ${hidden}::uuid)`,
      );
      expect(await ids()).toEqual([kept!]);
    });

    test('without a preferences row the distance is discovery.default_distance_km, held to 1..500 (P-1000)', async () => {
      const plain = await newMember({ city: await newCity('NG', 'live') });
      const [before] = await admin.db.execute<{ value: unknown }>(sql`
        SELECT value FROM remote_config WHERE key = 'discovery.default_distance_km'`);
      const set = (value: string) =>
        admin.db.execute(sql`
          UPDATE remote_config SET value = ${value}::jsonb WHERE key = 'discovery.default_distance_km'`);
      try {
        await set('40');
        expect((await reader().filters(plain)).max_distance_km).toBe(40);
        // Outside the column's CHECK, or not a whole number: the 25 km default.
        await set('900');
        expect((await reader().filters(plain)).max_distance_km).toBe(25);
        await set('12.5');
        expect((await reader().filters(plain)).max_distance_km).toBe(25);
      } finally {
        await set(JSON.stringify(before!.value));
      }
    });

    test('the viewer’s filters, defaulted without a preferences row; the city', async () => {
      const city = await newCity('NG', 'live');
      const plain = await newMember({ city });
      expect(await reader().filters(plain)).toEqual({
        max_distance_km: 25,
        age_min: 18,
        age_max: 45,
      });
      await admin.db.execute(sql`
      INSERT INTO partner_preferences (user_id, age_min, age_max, max_distance_km) VALUES (${plain}::uuid, 24, 38, 60)`);
      expect(await reader().filters(plain)).toEqual({
        max_distance_km: 60,
        age_min: 24,
        age_max: 38,
      });
      // The city's name comes in the same read (GAP-MOD07-43).
      expect(await reader().cityOf(plain)).toEqual({ id: city, name: `Deck ${run}` });
      expect(await reader().cityOf(await newMember())).toBeNull();
    });

    test('scarcity counts only verified, active members who joined the city this week', async () => {
      const city = await newCity('NG', 'live');
      await newMember({ city });
      await newMember({ city, verified: false });
      await newMember({ city, status: 'restricted' });
      const old = await newMember({ city });
      await admin.db.execute(
        sql`UPDATE users SET created_at = now() - interval '9 days' WHERE id = ${old}::uuid`,
      );
      const viewer = await newMember();
      expect(await reader().joinedThisWeek(viewer, city)).toBe(1);
    });

    test('another live market, and the waitlist outside the member’s country (as changes)', async () => {
      const member = await newMember({ country: 'NG' });
      const before = await reader().waitlistCount(member);
      const [entry] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO waitlist_entries (city_text, country, channel, identifier_hash, consented_at, status, confirmed_at)
      VALUES ('Accra', 'GH', 'email', sha256(${`wl-${run}`}::bytea), now(), 'confirmed', now())
      RETURNING id::text AS id`);
      waitlist.push(entry!.id);
      expect(await reader().waitlistCount(member)).toBe(before + 1);
      // The count only: the member role still cannot read a waitlist row.
      await expect(
        withMemberTx(database, member, (tx) =>
          tx.execute(sql`SELECT id FROM waitlist_entries LIMIT 1`),
        ),
      ).rejects.toThrow();
      await newCity('GH', 'live');
      expect(await reader().otherMarketOpen(member)).toBe(true);
    });

    test('the local day defaults to the member’s own (MOD-07-API-04’s memberLocalDay)', async () => {
      const member = await newMember();
      expect(await postgresDeckReader(database).localDay(member)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('migration 0066: the distance bands, public, in the discovery group', async () => {
      expect(await reader().config('discovery.distance_bands_km')).toEqual([2, 5, 10, 25, 50, 100]);
      const [row] = await admin.db.execute<{
        is_public: boolean;
        group_key: string;
        value_type: string;
      }>(sql`
      SELECT is_public, group_key, value_type FROM remote_config WHERE key = 'discovery.distance_bands_km'`);
      expect(row).toEqual({ is_public: true, group_key: 'discovery', value_type: 'json' });
    });

    test('visibleToViewer: not self, not hidden, active only, not blocked either way, not hidden by the viewer', async () => {
      const viewer = await newMember();
      const shown = await newMember();
      const hiddenProfile = await newMember();
      const restricted = await newMember({ status: 'restricted' });
      const blockedByViewer = await newMember();
      const blockingViewer = await newMember();
      const hiddenByViewer = await newMember();
      await admin.db.execute(
        sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'member_break' WHERE user_id = ${hiddenProfile}::uuid`,
      );
      await admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES
        (${viewer}::uuid, ${blockedByViewer}::uuid, 'spec_profile'),
        (${blockingViewer}::uuid, ${viewer}::uuid, 'spec_profile')`);
      await admin.db.execute(
        sql`INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${viewer}::uuid, ${hiddenByViewer}::uuid)`,
      );
      const ids = [
        viewer,
        shown,
        hiddenProfile,
        restricted,
        blockedByViewer,
        blockingViewer,
        hiddenByViewer,
      ];
      // As the admin role (no row-level policy) so the fragment alone decides.
      const rows = await admin.db.execute<{ id: string }>(sql`
      SELECT p.user_id::text AS id FROM profiles p
       WHERE p.user_id IN (${sql.join(
         ids.map((i) => sql`${i}::uuid`),
         sql`, `,
       )}) AND ${visibleToViewer(viewer, 'p')}`);
      expect(rows.map((row) => row.id)).toEqual([shown]);
      // Under the viewer's member transaction too.
      const asMember = await withMemberTx(database, viewer, (tx) =>
        tx.execute<{ id: string }>(sql`
        SELECT p.user_id::text AS id FROM profiles p
         WHERE p.user_id IN (${sql.join(
           ids.map((i) => sql`${i}::uuid`),
           sql`, `,
         )}) AND ${visibleToViewer(viewer, 'p')}`),
      );
      expect(asMember.map((row) => row.id)).toEqual([shown]);
    });
  },
);
