import { createDatabase } from '@1minitman/db';
import { TEST_ADMIN_AREA_PREFIX, withSharedTablesLock } from '@1minitman/db/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createMemberAnnouncements } from './infrastructure/member-announcements';

// MOD-11-API-05c-b on the local PostgreSQL, migrated through 0031: the member read and dismiss
// (GAP-MOD11-41, -46, -47) run as app_api under row-level security. Every announcement but one
// is for a city made for this run, so rows other runs leave cannot match; the all-member one is
// checked by containment. Every row written here is synthetic and removed again.
const urls = {
  member: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  owner: process.env.DATABASE_MIGRATION_URL,
};
const ready = Boolean(urls.member && urls.admin && urls.owner);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'Announcement tests need DATABASE_URL, ADMIN_DATABASE_URL and DATABASE_MIGRATION_URL in CI',
  );
}

const admin = ready ? postgres(urls.admin!, { max: 2, onnotice: () => {} }) : null;
const store = ready
  ? createMemberAnnouncements(
      createDatabase({ url: urls.member!, surface: 'member', appEnv: 'local', max: 2 }),
    )
  : null;
const run = randomUUID().replaceAll('-', '').slice(0, 10);
const key = (name: string) => `t.ann.${run}.${name}`;

const made = { users: [] as string[], announcements: [] as string[], approvals: [] as string[] };
let cityId = 0;
let otherCityId = 0;
let staffId = '';

const addCity = async (name: string, lon: number) => {
  const [row] = await admin!<{ id: number }[]>`
    INSERT INTO cities (country, name, ascii_name, admin_area, centroid, timezone, market_status)
    VALUES ('NG', ${name}, ${`${name} ${run}`}, ${`${TEST_ADMIN_AREA_PREFIX}${run}`},
            ST_SetSRID(ST_MakePoint(${lon}, ${-(40 + Math.random() * 5)}), 4326)::geography,
            'Africa/Lagos', 'live')
    RETURNING id`;
  return row!.id;
};

interface MemberSpec {
  status?: string;
  country?: string;
  role?: string;
  plan?: string;
  locale?: string;
  city?: number;
}
const member = async (spec: MemberSpec = {}) => {
  const [user] = await admin!<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step, country, role, plan, locale)
    VALUES (${`ann-${run}-${made.users.length}@example.test`}, 'Synthetic',
            ${spec.status ?? 'active'}, 10, ${spec.country ?? 'NG'}, ${spec.role ?? 'BASIC'},
            ${spec.plan ?? 'free'}, ${spec.locale ?? 'en'})
    RETURNING id`;
  made.users.push(user!.id);
  await admin!`INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                                     city_id)
               VALUES (${user!.id}, 'Synthetic', DATE '1995-01-01', 'woman', 'men', 'long_term',
                       ${spec.city ?? cityId})`;
  return user!.id;
};

interface AnnouncementSpec {
  audience?: Record<string, (string | number)[]>;
  placement?: string[];
  status?: string;
  starts?: string;
  ends?: string | null;
  dismissible?: boolean;
  priority?: number;
  cta?: boolean;
  approval?: string | null;
}
const announcement = async (spec: AnnouncementSpec = {}) => {
  const audience = spec.audience ?? { city_ids: [cityId] };
  const [row] = await admin!<{ id: string }[]>`
    INSERT INTO in_app_announcements (title_key, body_key, cta_label_key, cta_deep_link, placement,
                                      audience, starts_at, ends_at, dismissible, priority, status,
                                      approval_id)
    VALUES (${key('title')}, ${key('body')}, ${spec.cta ? key('cta') : null},
            ${spec.cta ? '/home' : null}, ${spec.placement ?? ['home_banner']}::text[],
            ${admin!.json(audience)},
            now() + ${spec.starts ?? '-1 hour'}::interval,
            ${spec.ends === undefined ? null : spec.ends}::interval + now(),
            ${spec.dismissible ?? true}, ${spec.priority ?? 3},
            ${spec.status ?? 'published'}::content_status_t, ${spec.approval ?? null})
    RETURNING id`;
  made.announcements.push(row!.id);
  return row!.id;
};

const dismissals = async (userId: string) => {
  const [row] = await admin!<{ n: number }[]>`
    SELECT count(*)::int AS n FROM announcement_dismissals WHERE user_id = ${userId}`;
  return row!.n;
};
const idsFor = async (userId: string, placement: 'home_banner' | 'inbox' = 'home_banner') =>
  (await store!.list(userId, placement)).map((item) => item.id);

beforeAll(async () => {
  if (!ready) return;
  cityId = await addCity('Annlive', -(25 + Math.random() * 5));
  otherCityId = await addCity('Annother', -(32 + Math.random() * 5));
  const [staff] = await admin!<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status)
    VALUES (${`ann-staff-${run}@example.test`}, 'Synthetic Staff', 'Synthetic', 'invited')
    RETURNING id`;
  staffId = staff!.id;
  await admin!`
    INSERT INTO i18n_strings (key, locale, value, status) VALUES
      (${key('title')}, 'en', 'Title in English', 'published'),
      (${key('title')}, 'fr', 'Titre en français', 'published'),
      (${key('body')}, 'en', 'Body in English', 'published'),
      (${key('body')}, 'fr', 'Corps (brouillon)', 'draft'),
      (${key('cta')}, 'en', 'Open', 'published')`;
});

afterAll(async () => {
  if (ready) {
    await admin!`DELETE FROM in_app_announcements WHERE id = ANY(${made.announcements})`;
    const owner = postgres(urls.owner!, { max: 1, onnotice: () => {} });
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM admin_approvals WHERE id = ANY(${made.approvals})`;
      await tx`DELETE FROM admin_users WHERE id = ${staffId || null}`;
    });
    await owner.end();
    await withSharedTablesLock(
      () => admin!`DELETE FROM users WHERE id = ANY(${made.users})`,
      urls.admin,
    );
    await admin!`DELETE FROM i18n_strings WHERE key LIKE ${`t.ann.${run}.%`}`;
    await admin!`DELETE FROM cities WHERE id = ANY(${[cityId, otherCityId]})`;
  }
  await admin?.end();
});

describe.skipIf(!ready)('GET /v1/me/announcements: who sees what (GAP-MOD11-41, -46)', () => {
  test('a published one in its window, for the placement, with text in the locale else en', async () => {
    const id = await announcement({ placement: ['home_banner', 'inbox'], cta: true });
    const fr = await member({ locale: 'fr' });
    const [item] = await store!.list(fr, 'inbox');
    expect(item).toEqual({
      id,
      title_key: key('title'),
      title: 'Titre en français',
      body_key: key('body'),
      // The fr body is a draft: English is shown (rule 14).
      body: 'Body in English',
      cta_label_key: key('cta'),
      cta_label: 'Open',
      cta_deep_link: '/home',
      placement: ['home_banner', 'inbox'],
      dismissible: true,
      priority: 3,
      starts_at: expect.any(String),
      ends_at: null,
    });
    const en = await member();
    expect((await store!.list(en, 'home_banner'))[0]).toMatchObject({
      id,
      title: 'Title in English',
    });
  });

  test('not a draft, an archived one, one yet to start, one ended, or another placement', async () => {
    const live = await announcement({ ends: '1 hour' });
    const hidden = [
      await announcement({ status: 'draft' }),
      await announcement({ status: 'archived' }),
      await announcement({ starts: '1 hour' }),
      await announcement({ starts: '-2 hours', ends: '-1 hour' }),
      await announcement({ placement: ['inbox'] }),
    ];
    const ids = await idsFor(await member());
    expect(ids).toContain(live);
    for (const id of hidden) expect(ids).not.toContain(id);
  });

  test('every audience key narrows', async () => {
    const byCountry = await announcement({ audience: { city_ids: [cityId], countries: ['GH'] } });
    const byRole = await announcement({
      audience: { city_ids: [cityId], roles: ['PENDING_REVIEW'] },
    });
    const byPlan = await announcement({ audience: { city_ids: [cityId], plans: ['gold'] } });
    const byLocale = await announcement({ audience: { city_ids: [cityId], locales: ['pcm'] } });
    const elsewhere = await announcement({ audience: { city_ids: [otherCityId] } });

    const plain = await idsFor(await member());
    for (const id of [byCountry, byRole, byPlan, byLocale, elsewhere]) {
      expect(plain).not.toContain(id);
    }
    expect(await idsFor(await member({ country: 'GH' }))).toContain(byCountry);
    expect(await idsFor(await member({ role: 'PENDING_REVIEW' }))).toContain(byRole);
    expect(await idsFor(await member({ plan: 'gold' }))).toContain(byPlan);
    expect(await idsFor(await member({ locale: 'pcm' }))).toContain(byLocale);
    const there = await idsFor(await member({ city: otherCityId }));
    expect(there).toContain(elsewhere);
    expect(there).not.toContain(byCountry);
  });

  test('{} is every active member; a member who is not active sees none', async () => {
    const [approval] = await admin!<{ id: string }[]>`
      INSERT INTO admin_approvals (permission_key, action, target_type, reason, requested_by)
      VALUES ('announcements.manage', 'announcement.publish', 'in_app_announcements',
              'Synthetic test approval', ${staffId})
      RETURNING id`;
    made.approvals.push(approval!.id);
    const everyone = await announcement({ audience: {}, approval: approval!.id });
    const local = await announcement();

    expect(await idsFor(await member({ city: otherCityId }))).toContain(everyone);
    for (const status of ['onboarding', 'restricted']) {
      const ids = await idsFor(await member({ status }));
      expect(ids).toEqual([]);
      expect(ids).not.toContain(local);
    }
  });

  test('by priority (1 first), then the newest start; at most 20', async () => {
    const city = await addCity('Annorder', -(20 + Math.random() * 3));
    const audience = { city_ids: [city] };
    const late = await announcement({ audience, priority: 2, starts: '-1 minute' });
    const early = await announcement({ audience, priority: 2, starts: '-2 hours' });
    const first = await announcement({ audience, priority: 1, starts: '-3 hours' });
    const last = await announcement({ audience, priority: 5, starts: '-1 minute' });
    const ours = [first, late, early, last];
    const ids = (await idsFor(await member({ city }))).filter((id) => ours.includes(id));
    expect(ids).toEqual(ours);

    for (let n = 0; n < 18; n += 1) await announcement({ audience });
    expect(await idsFor(await member({ city }))).toHaveLength(20);
    await admin!`DELETE FROM in_app_announcements WHERE audience = ${admin!.json(audience)}`;
    await withSharedTablesLock(
      () =>
        admin!`DELETE FROM users WHERE id IN (SELECT user_id FROM profiles WHERE city_id = ${city})`,
      urls.admin,
    );
    await admin!`DELETE FROM cities WHERE id = ${city}`;
  });
});

describe.skipIf(!ready)('POST /v1/me/announcements/{id}/dismiss (GAP-MOD11-47)', () => {
  test('dismisses it for this member only; a repeat is the same', async () => {
    const id = await announcement();
    const me = await member();
    const other = await member();
    expect(await store!.dismiss(me, id)).toBe('dismissed');
    expect(await idsFor(me)).not.toContain(id);
    expect(await idsFor(other)).toContain(id);
    expect(await store!.dismiss(me, id)).toBe('dismissed');
    expect(await dismissals(me)).toBe(1);
    expect(await dismissals(other)).toBe(0);
  });

  test('not_dismissible writes nothing', async () => {
    const id = await announcement({ dismissible: false });
    const me = await member();
    expect(await store!.dismiss(me, id)).toBe('not_dismissible');
    expect(await idsFor(me)).toContain(id);
    expect(await dismissals(me)).toBe(0);
  });

  test('not_found for one the member cannot see, or none at all', async () => {
    const me = await member();
    const cases = [
      await announcement({ audience: { city_ids: [otherCityId] } }),
      await announcement({ status: 'draft' }),
      await announcement({ starts: '-2 hours', ends: '-1 hour' }),
      randomUUID(),
    ];
    for (const id of cases) expect(await store!.dismiss(me, id)).toBe('not_found');
    const visible = await announcement();
    expect(await store!.dismiss(await member({ status: 'restricted' }), visible)).toBe('not_found');
    expect(await dismissals(me)).toBe(0);
  });

  test('a second member outside the audience (another country) gets not_found and writes nothing; one inside dismisses (P-1020)', async () => {
    const id = await announcement({ audience: { city_ids: [cityId], countries: ['GH'] } });
    const outside = await member({ country: 'NG' });
    const inside = await member({ country: 'GH' });
    expect(await store!.dismiss(outside, id)).toBe('not_found');
    expect(await dismissals(outside)).toBe(0);
    const [none] = await admin!<{ n: number }[]>`
      SELECT count(*)::int AS n FROM announcement_dismissals WHERE announcement_id = ${id}`;
    expect(none!.n).toBe(0);
    // Control: a member in the audience dismisses the same announcement.
    expect(await idsFor(inside)).toContain(id);
    expect(await store!.dismiss(inside, id)).toBe('dismissed');
    expect(await dismissals(inside)).toBe(1);
    expect(await idsFor(inside)).not.toContain(id);
  });
});
