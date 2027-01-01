import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { postgresHelpStore } from './index';

// MOD-14-API-01 (P-0540; rules 1, 3; TRX-325) on PostgreSQL, as the member API: articles in three
// locales read from their live revision only, with the English fallback; accents folded in
// search; one vote per member or visit, the counters moving with it, concurrent votes counted once;
// the rating shown only once `help.min_votes_for_rate` is set and reached. Fixtures are written by
// the owner and removed afterwards. `help.min_votes_for_rate` is a seeded key (0283): the test
// sets it, then puts back the row as it found it, so a suite run after this one on the same
// database sees the seed (P-1410, TRX-1185).

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !ownerUrl)('help on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const slug = (name: string) => `t-${run}-${name}`;
  const articles: string[] = [];
  const users: string[] = [];
  let admin = '';
  let category = 0;
  let categoryKey = '';
  /** `help.min_votes_for_rate` before this suite: its value as JSON text, or absent. */
  let minVotesBefore: { value: string | null } | undefined;

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [seeded] = await owner<{ value: string | null }[]>`
      SELECT value::text AS value FROM remote_config WHERE key = 'help.min_votes_for_rate'`;
    minVotesBefore = seeded ? { value: seeded.value } : undefined;
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`help.${run}@1minit.com`}, 'Synthetic Editor', 'Editor', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    admin = a!.id;
    categoryKey = `t_${run}`;
    const [c] = await owner<{ id: number }[]>`
      INSERT INTO help_categories (key, title_key, icon, sort)
      VALUES (${categoryKey}, 'help.test', 'info', 9) RETURNING id`;
    category = c!.id;
  });

  afterAll(async () => {
    if (articles.length > 0) {
      // Clean-up only: content_revisions is append-only (as consent_records in other suites).
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM help_article_votes WHERE article_id = ANY(${articles}::uuid[])`;
        await tx`DELETE FROM help_articles WHERE id = ANY(${articles}::uuid[])`;
        await tx`DELETE FROM content_revisions
                  WHERE entity_type = 'help_articles' AND entity_id = ANY(${articles}::text[])`;
      });
    }
    await owner`DELETE FROM help_categories WHERE id = ${category}`;
    // The key as this suite found it: the seeded row's value back, or no row if there was none.
    // `::text` first: with a bare `::jsonb` the driver sends the text as a JSON string ("null").
    if (minVotesBefore) {
      await owner`
        UPDATE remote_config SET value = ${minVotesBefore.value}::text::jsonb
         WHERE key = 'help.min_votes_for_rate'`;
    } else {
      await owner`DELETE FROM remote_config WHERE key = 'help.min_votes_for_rate'`;
    }
    if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    await owner.end();
    await database.close();
  });

  /** A published article (its live revision written by the workflow triggers). */
  const publish = async (
    name: string,
    locale: 'en' | 'pcm' | 'fr',
    title: string,
    extra: {
      summary?: string;
      body?: string;
      popular?: boolean;
      audience?: 'member' | 'staff';
      related?: string[];
    } = {},
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO help_articles (category_id, slug, locale, title, summary, body_md, is_popular,
                                 status, approved_by, last_reviewed_at, native_reviewed_by,
                                 native_reviewed_at, audience, related_ids)
      VALUES (${category}, ${slug(name)}, ${locale}, ${title}, ${extra.summary ?? null},
              ${extra.body ?? null}, ${extra.popular ?? false}, 'published', ${admin}::uuid, now(),
              ${locale === 'en' ? null : admin}::uuid, ${locale === 'en' ? null : new Date()},
              ${extra.audience ?? 'member'}, ${`{${(extra.related ?? []).join(',')}}`}::uuid[])
      RETURNING id::text AS id`;
    articles.push(row!.id);
    return row!.id;
  };
  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`help.${run}.${users.length}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };
  const counters = async (id: string) =>
    (
      await owner<{ yes: number; no: number }[]>`
        SELECT helpful_yes AS yes, helpful_no AS no FROM help_articles WHERE id = ${id}::uuid`
    ).map((r) => ({ ...r }))[0];
  const mine = <T extends { slug: string }>(items: T[]) =>
    items.filter((item) => item.slug.startsWith(`t-${run}-`));

  test('rule 1 in three locales: the live revision, else English with fallback', async () => {
    const store = postgresHelpStore(database);
    const payEn = await publish('pay', 'en', 'Paying for Premium', {
      summary: 'Cards and transfers',
    });
    const payFr = await publish('pay', 'fr', 'Payer Premium', { summary: 'Cartes et virements' });
    await publish('safe', 'en', 'Staying safe', { popular: true });
    await publish('safe', 'pcm', 'How to stay safe', { popular: true });
    const pick = async (locale: 'en' | 'pcm' | 'fr') =>
      mine(await store.list({ locale, words: [], categoryKey }, 20)).map((a) => [
        a.slug.slice(-4),
        a.locale,
        a.fallback,
        a.title,
      ]);
    expect(await pick('en')).toEqual([
      ['-pay', 'en', false, 'Paying for Premium'],
      ['safe', 'en', false, 'Staying safe'],
    ]);
    expect(await pick('fr')).toEqual([
      ['-pay', 'fr', false, 'Payer Premium'],
      ['safe', 'en', true, 'Staying safe'],
    ]);
    expect(await pick('pcm')).toEqual([
      ['-pay', 'en', true, 'Paying for Premium'],
      ['safe', 'pcm', false, 'How to stay safe'],
    ]);
    expect(
      mine(await store.list({ locale: 'en', words: [], popular: true, categoryKey }, 20)),
    ).toHaveLength(1);
    const read = await store.get(slug('pay'), 'pcm');
    // P-1215 (TRX-989): the id is the row served, here the English one for pcm.
    expect(read).toMatchObject({
      id: payEn,
      locale: 'en',
      fallback: true,
      category_key: categoryKey,
      title: 'Paying for Premium',
      steps: [],
      related: [],
      applies_to_plans: [],
      platforms: ['all'],
    });
    expect(read!.rating).toBeUndefined();
    expect((await store.get(slug('pay'), 'fr'))?.id).toBe(payFr);
    expect(await store.get(slug('none'), 'en')).toBeNull();
  });

  test('rule 1: an edit in review never shows; archived or expired articles do not', async () => {
    const store = postgresHelpStore(database);
    const id = await publish('edit', 'en', 'The published title');
    // published -> draft keeps the live revision serving (v3.4 B2).
    await owner`UPDATE help_articles SET status = 'draft', title = 'A draft title', version = 2
                 WHERE id = ${id}::uuid`;
    expect((await store.get(slug('edit'), 'en'))?.title).toBe('The published title');
    const gone = await publish('gone', 'en', 'Archived soon');
    await owner`UPDATE help_articles SET status = 'archived' WHERE id = ${gone}::uuid`;
    expect(await store.get(slug('gone'), 'en')).toBeNull();
    const old = await publish('old', 'en', 'Expired');
    await owner`UPDATE help_articles SET unpublish_at = now() - interval '1 minute'
                 WHERE id = ${old}::uuid`;
    expect(await store.get(slug('old'), 'en')).toBeNull();
    const titles = mine(await store.list({ locale: 'en', words: [], categoryKey }, 50)).map(
      (a) => a.title,
    );
    expect(titles).toContain('The published title');
    expect(titles).not.toContain('Archived soon');
    expect(titles).not.toContain('Expired');
  });

  test('audience (P-1201): a staff article is never listed, searched, read, voted on or named as related; it answers as a missing one', async () => {
    const store = postgresHelpStore(database);
    const staff = await publish('staffonly', 'en', 'Refund runbook for agents', {
      summary: 'Zebracode steps',
      audience: 'staff',
    });
    await publish('staffonly', 'fr', 'Remboursement pour agents', { audience: 'staff' });
    await publish('withrel', 'en', 'Member article with a related staff one', {
      related: [staff],
    });
    const slugs = async (locale: 'en' | 'pcm' | 'fr', words: string[] = []) =>
      mine(await store.list({ locale, words, categoryKey }, 50)).map((a) => a.slug);
    expect(await slugs('en')).not.toContain(slug('staffonly'));
    expect(await slugs('fr')).not.toContain(slug('staffonly'));
    expect(await slugs('en', ['zebracode'])).toEqual([]);
    expect(await store.get(slug('staffonly'), 'en')).toBeNull();
    expect(await store.get(slug('staffonly'), 'fr')).toBeNull();
    expect((await store.get(slug('withrel'), 'en'))?.related).toEqual([]);
    const m = await member();
    const yes = { helpful: true, openedChat: false };
    expect(await store.vote({ memberId: m }, slug('staffonly'), 'en', yes)).toBe(false);
    const visit = createHash('sha256').update('visit-staff-article-0001').digest();
    expect(await store.vote({ visitHash: visit }, slug('staffonly'), 'en', yes)).toBe(false);
    expect(await counters(staff)).toEqual({ yes: 0, no: 0 });

    // Moved to member, the article still serves nothing until it is published again: its live
    // revision was published for staff.
    await owner`UPDATE help_articles SET audience = 'member' WHERE id = ${staff}::uuid`;
    expect(await store.get(slug('staffonly'), 'en')).toBeNull();
    expect(await slugs('en')).not.toContain(slug('staffonly'));
    await owner`UPDATE help_articles SET version = version + 1 WHERE id = ${staff}::uuid`;
    expect((await store.get(slug('staffonly'), 'en'))?.title).toBe('Refund runbook for agents');
    expect((await store.get(slug('withrel'), 'en'))?.related).toEqual([slug('staffonly')]);
  });

  test('search folds accents on both sides, needs every word, and pages in slug order', async () => {
    const store = postgresHelpStore(database);
    await publish('yo', 'en', 'Ọjà rẹ ti dé', { body: 'Àwọn ìwé' });
    await publish('cafe', 'en', 'Café meetups', { summary: 'Choosing a public place' });
    const found = async (q: string) =>
      mine(await store.list({ locale: 'en', words: q.split(' '), categoryKey }, 20)).map(
        (a) => a.title,
      );
    expect(await found('oja')).toEqual(['Ọjà rẹ ti dé']);
    expect(await found('ỌJÀ')).toEqual(['Ọjà rẹ ti dé']);
    expect(await found('awon')).toEqual(['Ọjà rẹ ti dé']);
    expect(await found('CAFE public')).toEqual(['Café meetups']);
    expect(await found('cafe private')).toEqual([]);
    expect(await found('100%')).toEqual([]);
    const first = mine(await store.list({ locale: 'en', words: [], categoryKey }, 2));
    expect(first.length).toBeGreaterThan(0);
    const after = await store.list(
      { locale: 'en', words: [], categoryKey, after: { slug: first.at(-1)!.slug } },
      50,
    );
    expect(after.every((a) => a.slug > first.at(-1)!.slug)).toBe(true);
  });

  test('rule 3: one vote per member or visit; changing it moves the counters; counted once when concurrent', async () => {
    const store = postgresHelpStore(database);
    const id = await publish('vote', 'en', 'Voting');
    const m = await member();
    const yes = { helpful: true, openedChat: false };
    const no = { helpful: false, openedChat: true };
    expect(await store.vote({ memberId: m }, slug('vote'), 'en', yes)).toBe(true);
    expect(await counters(id)).toEqual({ yes: 1, no: 0 });
    expect(await store.vote({ memberId: m }, slug('vote'), 'en', yes)).toBe(true);
    expect(await counters(id)).toEqual({ yes: 1, no: 0 });
    expect(await store.vote({ memberId: m }, slug('vote'), 'en', no)).toBe(true);
    expect(await counters(id)).toEqual({ yes: 0, no: 1 });
    const visit = createHash('sha256').update('visit-abcdefghijklmnop').digest();
    await store.vote({ visitHash: visit }, slug('vote'), 'en', yes);
    await store.vote({ visitHash: visit }, slug('vote'), 'en', yes);
    expect(await counters(id)).toEqual({ yes: 1, no: 1 });
    // The same visit voting four times at once: one vote.
    const other = createHash('sha256').update('visit-qrstuvwxyz012345').digest();
    await Promise.all(
      [1, 2, 3, 4].map(() => store.vote({ visitHash: other }, slug('vote'), 'en', no)),
    );
    expect(await counters(id)).toEqual({ yes: 1, no: 2 });
    const votes = await owner<{ member: boolean; opened: boolean }[]>`
      SELECT user_id IS NOT NULL AS member, opened_chat AS opened FROM help_article_votes
       WHERE article_id = ${id}::uuid ORDER BY created_at, id`;
    expect(votes.map((v) => ({ ...v }))).toEqual([
      { member: true, opened: true },
      { member: false, opened: false },
      { member: false, opened: true },
    ]);
    // Only the hash of a visit is kept.
    const [stored] = await owner<{ hash: Uint8Array }[]>`
      SELECT anon_device_hash AS hash FROM help_article_votes
       WHERE article_id = ${id}::uuid AND user_id IS NULL ORDER BY created_at LIMIT 1`;
    expect(Buffer.from(stored!.hash).equals(visit)).toBe(true);
    expect(await store.vote({ memberId: m }, slug('none'), 'en', yes)).toBe(false);
  });

  test('the database refuses a vote on an article that is not live, even called directly', async () => {
    const archived = await publish('arch', 'en', 'Archived');
    await owner`UPDATE help_articles SET status = 'archived' WHERE id = ${archived}::uuid`;
    const [draft] = await owner<{ id: string }[]>`
      INSERT INTO help_articles (category_id, slug, locale, title)
      VALUES (${category}, ${slug('draft')}, 'en', 'Never published') RETURNING id::text AS id`;
    articles.push(draft!.id);
    const visit = createHash('sha256').update('visit-direct-call-0001').digest();
    for (const id of [archived, draft!.id]) {
      const code = await database.db
        .transaction((tx) =>
          tx.execute(sql`SELECT cast_help_vote(${id}::uuid, true, false, ${visit}::bytea)`),
        )
        .then(
          () => 'ok',
          (error: unknown) =>
            (error as { code?: string; cause?: { code?: string } }).cause?.code ??
            (error as { code?: string }).code,
        );
      expect(code).toBe('P0002');
      expect(await counters(id)).toEqual({ yes: 0, no: 0 });
    }
  });

  test('the rating shows only once help.min_votes_for_rate is set and reached; reads count views', async () => {
    const store = postgresHelpStore(database);
    const id = await publish('rated', 'en', 'Rated');
    await owner`UPDATE help_articles SET helpful_yes = 3, helpful_no = 1 WHERE id = ${id}::uuid`;
    expect((await store.get(slug('rated'), 'en'))?.rating).toBeUndefined();
    await owner`
      INSERT INTO remote_config (key, value, value_type, description)
      VALUES ('help.min_votes_for_rate', '5', 'int', 'test')
      ON CONFLICT (key) DO UPDATE SET value = '5'`;
    expect((await store.get(slug('rated'), 'en'))?.rating).toBeUndefined();
    await owner`UPDATE remote_config SET value = '4' WHERE key = 'help.min_votes_for_rate'`;
    expect((await store.get(slug('rated'), 'en'))?.rating).toEqual({
      helpful_yes: 3,
      helpful_no: 1,
    });
    const [views] = await owner<{ n: number }[]>`
      SELECT view_count::int AS n FROM help_articles WHERE id = ${id}::uuid`;
    expect(views!.n).toBe(3);
  });

  test('categories: the active ones in sort order', async () => {
    const store = postgresHelpStore(database);
    const items = await store.categories();
    const ours = items.find((c) => c.key === categoryKey);
    expect(ours).toEqual({
      key: categoryKey,
      title_key: 'help.test',
      icon: 'info',
      deep_link: null,
    });
    await owner`UPDATE help_categories SET is_active = false WHERE id = ${category}`;
    expect((await store.categories()).some((c) => c.key === categoryKey)).toBe(false);
    await owner`UPDATE help_categories SET is_active = true WHERE id = ${category}`;
  });
});
