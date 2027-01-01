import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import { createEntitlementResolver } from '@1minitman/entitlements';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { postgresEntitlementSource } from '../member-identity/infrastructure/account-repository';
import {
  createMemberPlanChoices,
  postgresMemberPlanChoicesStore,
  type MemberPlanChoices,
} from './index';

// MOD-10-API-07 (P-0514, TRX-301) on PostgreSQL through the member login: BL6 lapse choices
// against the role after the lapse (0120), GD2 countries and GD3 ticks for a Gold member or a
// verified member in the Gold flow, and that countries stored early grant nothing. Fixtures and
// clean-up go through the owner; every row is synthetic and this run's own.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const DAY = 86_400_000;

describe.skipIf(!memberUrl || !ownerUrl)('member billing on PostgreSQL (MOD-10-API-07)', () => {
  let database: Database;
  let owner: postgres.Sql;
  let billing: MemberPlanChoices;
  let production: MemberPlanChoices;
  let n = 0;

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    billing = createMemberPlanChoices({
      store: postgresMemberPlanChoicesStore(database, { environments: ['production', 'sandbox'] }),
    });
    production = createMemberPlanChoices({
      store: postgresMemberPlanChoicesStore(database, { environments: ['production'] }),
    });
  });

  afterAll(async () => {
    const mine = owner`SELECT id FROM users WHERE email LIKE ${`bill.${run}.%`}`;
    await owner`DELETE FROM subscriptions WHERE user_id IN (${mine})`;
    await owner`DELETE FROM entitlement_grants WHERE user_id IN (${mine})`;
    await owner`DELETE FROM users WHERE email LIKE ${`bill.${run}.%`}`;
    await owner.end();
    await database.close();
  });

  const newMember = async (country: string | null = 'NG') => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`bill.${run}.${n}@example.test`}, ${country})
      RETURNING id::text AS id`;
    return row!.id;
  };

  /** A Premium member whose subscription lapses at `lapseAt` (grace or a period-end cancel). */
  const lapsingPremium = async (
    lapseAt: Date,
    grace = false,
    environment = 'production',
    renewing = false,
    /** P-1285: a web cancel as billing.sync stores it, status `cancelled`. */
    cancelled = false,
  ) => {
    const member = await newMember();
    const { grantId } = await setMemberRoleForTest(member, {
      role: 'CLASSIC',
      plan: 'premium',
      grant: { source: 'subscription', plan: 'premium' },
    });
    const [price] = await owner<{ id: string }[]>`SELECT id::text AS id FROM prices LIMIT 1`;
    const [sub] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end,
                                 cancel_at_period_end, grace_ends_at, environment)
      VALUES (${member}, 'premium', ${price!.id}, 'flutterwave', ${`sub-${run}-${n}`},
              ${grace ? 'grace' : cancelled ? 'cancelled' : 'active'}, now() - interval '20 days',
              ${grace ? new Date(Date.now() - DAY) : lapseAt}, ${!grace && !renewing},
              ${grace ? lapseAt : null}, ${environment})
      RETURNING id::text AS id`;
    // The grant names its subscription, as billing.sync writes it (no end date).
    await owner`UPDATE entitlement_grants SET source_id = ${sub!.id} WHERE id = ${grantId}`;
    return { member, subscription: sub!.id };
  };

  /** `count` active photos (the first main) and `clips` clips in the member's slots. */
  const media = async (member: string, count: number, clips = 0) => {
    const ids: string[] = [];
    for (let i = 0; i < count + clips; i += 1) {
      const kind = i < count ? 'photo' : 'clip';
      const [asset] = await owner<{ id: string }[]>`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                  moderation_status, duration_ms)
        VALUES (${member}, ${kind}, ${`u/${member}/${crypto.randomUUID()}`},
                ${kind === 'photo' ? 'image/jpeg' : 'video/mp4'}, 10, 'active', 'match', 'approved',
                ${kind === 'clip' ? 5000 : null})
        RETURNING id::text AS id`;
      await owner`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        VALUES (${member}, ${asset!.id}, ${kind}, ${kind === 'photo' ? i + 1 : i - count + 1},
                ${i === 0})`;
      ids.push(asset!.id);
    }
    return ids;
  };

  /** An open conversation of `member`'s, holding a chat slot unless `holds` is false. */
  const openChat = async (member: string, holds = true) => {
    const other = await newMember();
    const [a, b] = [member, other].sort();
    const [chat] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${a!}, ${b!})
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${chat!.id}, ${member}, ${holds}, ${holds ? new Date() : null}),
             (${chat!.id}, ${other}, false, NULL)`;
    return chat!.id;
  };

  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      const errors = (error.details as { errors?: { code: string }[] }).errors;
      return errors ? `${error.code}:${errors[0]!.code}` : error.code;
    }
  };

  test('BL6: saved against the role after the lapse (Free verified: 3 photos, 1 clip, no chat); a save replaces the last', async () => {
    const lapseAt = new Date(Date.now() + 3 * DAY);
    const { member, subscription } = await lapsingPremium(lapseAt);
    const [main, p2, p3, , clip] = await media(member, 4, 1);
    const first = await billing.saveLapseChoices(member, {
      kept_media_ids: [main!, p2!],
      kept_conversation_ids: [],
    });
    const saved = await billing.saveLapseChoices(member, {
      kept_media_ids: [main!, p2!, p3!, clip!],
      kept_conversation_ids: [],
    });
    const rows = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM lapse_choices WHERE user_id = ${member}`;
    const hideDays = (Date.parse(saved.hide_until) - Date.now()) / DAY;
    expect({
      first: first.kept_media_ids.length,
      saved: { ...saved, hide_until: Math.round(hideDays), saved_at: typeof saved.saved_at },
      rows: rows[0]!.n,
    }).toEqual({
      first: 2,
      saved: {
        subscription_id: subscription,
        to_role: 'ACTIVE',
        kept_media_ids: [main!, p2!, p3!, clip!],
        kept_conversation_ids: [],
        hide_until: 90,
        saved_at: 'string',
      },
      rows: 1,
    });
  });

  test('P-1380: with lapse.hide_extras_days at 0 a saved choice is still ahead of the lapse and honoured by it', async () => {
    const [was] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'lapse.hide_extras_days'`;
    // A committed write, restored in `finally`: the save under test runs through the member API's
    // own connection and transaction, which cannot see a value set in a transaction of this test
    // that is rolled back. Other suites on a shared database may read 0 for these few hundred
    // milliseconds; lapse_hide_end holds 0 to one day, so none of them can end a hide at once.
    await owner`UPDATE remote_config SET value = '0'::jsonb WHERE key = 'lapse.hide_extras_days'`;
    try {
      const lapseAt = new Date(Date.now() + 60_000);
      const { member } = await lapsingPremium(lapseAt);
      const [photosMax] = await owner<{ value: number }[]>`
        SELECT value FROM role_entitlements WHERE role = 'ACTIVE' AND entitlement_key = 'media.photos_max'`;
      const photos = await media(member, Number(photosMax!.value) + 2);
      // Keep the main and the last photo; the lapse must follow this choice, not the defaults.
      const kept = [photos[0]!, photos.at(-1)!];
      const saved = await billing.saveLapseChoices(member, {
        kept_media_ids: kept,
        kept_conversation_ids: [],
      });
      // The end is held to a day after the lapse (lapse_hide_end), ahead of it, where the lapse reads it.
      expect(Date.parse(saved.hide_until)).toBeGreaterThan(lapseAt.getTime());
      expect(Date.parse((await billing.readLapseChoices(member)).hide_until!)).toBe(
        Date.parse(saved.hide_until),
      );
      class Undo extends Error {}
      let hidden: string[] = [];
      await owner
        .begin(async (tx) => {
          await tx`SELECT apply_plan_lapse(${member}::uuid, 'premium'::plan_t, 'ACTIVE'::member_role_t)`;
          hidden = (
            await tx<{ id: string }[]>`
              SELECT media_id::text AS id FROM profile_media
               WHERE user_id = ${member} AND hidden_reason = 'plan_lapsed'`
          ).map((r) => r.id);
          throw new Undo();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Undo)) throw error;
        });
      // The chosen photos stay; the ones left out are hidden (a default lapse would hide the last).
      expect(hidden.some((id) => kept.includes(id))).toBe(false);
      expect(hidden.sort()).toEqual(photos.filter((p) => !kept.includes(p)).sort());
    } finally {
      await owner`UPDATE remote_config SET value = ${owner.json(was!.value as postgres.JSONValue)}
                  WHERE key = 'lapse.hide_extras_days'`;
    }
  });

  test('P-1380: the hide end BL6 shows is the one the lapse sets, with a choice saved', async () => {
    // A lapse due a minute from now: what the member sees, then the lapse itself.
    const lapseAt = new Date(Date.now() + 60_000);
    const { member } = await lapsingPremium(lapseAt);
    const [photosMax] = await owner<{ value: number }[]>`
      SELECT value FROM role_entitlements WHERE role = 'ACTIVE' AND entitlement_key = 'media.photos_max'`;
    const photos = await media(member, Number(photosMax!.value) + 2);
    await billing.saveLapseChoices(member, {
      kept_media_ids: [photos[0]!],
      kept_conversation_ids: [],
    });
    const shown = (await billing.readLapseChoices(member)).hide_until!;
    // The lapse in a transaction that is rolled back: the member's real lapse is not this test's.
    class Undo extends Error {}
    let set: Date | null = null;
    await owner
      .begin(async (tx) => {
        await tx`SELECT apply_plan_lapse(${member}::uuid, 'premium'::plan_t, 'ACTIVE'::member_role_t)`;
        const [row] = await tx<{ until: Date | null }[]>`
          SELECT max(hidden_until) AS until FROM profile_media
           WHERE user_id = ${member} AND hidden_reason = 'plan_lapsed'`;
        set = row!.until;
        throw new Undo();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Undo)) throw error;
      });
    expect(set).not.toBeNull();
    // The lapse ran up to a minute before the period end it was shown for; the same formula.
    expect(Math.abs(new Date(set!).getTime() - Date.parse(shown))).toBeLessThan(2 * 60_000);
  });

  test('P-0900: GET /v1/me/lapse-choices reads back the role after the lapse with its limits, then the saved choice; no lapse is 409', async () => {
    const lapseAt = new Date(Date.now() + 3 * DAY);
    const { member, subscription } = await lapsingPremium(lapseAt);
    const limitOf = async (key: string) =>
      (
        await owner<{ value: number | null }[]>`
          SELECT value FROM role_entitlements WHERE role = 'ACTIVE' AND entitlement_key = ${key}`
      )[0]?.value ?? null;
    const expectedLimits = {
      photos: await limitOf('media.photos_max'),
      clips: await limitOf('media.clips_max'),
      conversations: await limitOf('chat.open_conversations'),
    };
    const before = await billing.readLapseChoices(member);
    expect({ ...before, hide_until: typeof before.hide_until }).toEqual({
      subscription_id: subscription,
      lapse_at: lapseAt.toISOString(),
      // A verified (Black Badge) member keeps ACTIVE's limits after Premium, not BASIC's.
      to_role: 'ACTIVE',
      limits: expectedLimits,
      choice: null,
      hide_until: 'string',
    });
    const [main] = await media(member, 1);
    const saved = await billing.saveLapseChoices(member, {
      kept_media_ids: [main!],
      kept_conversation_ids: [],
    });
    const after = await billing.readLapseChoices(member);
    // P-1380: the date shown is the one the lapse will set, from the period end, not the choice's.
    const [expected] = await owner<{ end: Date }[]>`
      SELECT lapse_hide_end(${lapseAt.toISOString()}::timestamptz) AS "end"`;
    // The store writes microseconds ("…48.982000Z"): compared as instants.
    expect(after.choice).toEqual(saved);
    expect(Date.parse(after.hide_until!)).toBe(expected!.end.getTime());
    expect(Date.parse(before.hide_until!)).toBe(expected!.end.getTime());
    expect(await refusal(billing.readLapseChoices(await newMember()))).toBe('illegal_state');
  });

  test('BL6 refusals: no lapse coming (none, or renewing), over a limit, the main photo dropped, not own media or open chat', async () => {
    const { member } = await lapsingPremium(new Date(Date.now() + 5 * DAY));
    const [main, p2, p3, p4] = await media(member, 4);
    const chat = await openChat(member);
    const slotless = await openChat(member, false);
    const stranger = await newMember();
    const { member: renewing } = await lapsingPremium(
      new Date(Date.now() + 5 * DAY),
      false,
      'production',
      true,
    );
    const [theirs] = await media(stranger, 1);
    const nobody = await newMember();
    const keep = (kept_media_ids: string[], kept_conversation_ids: string[] = []) =>
      refusal(billing.saveLapseChoices(member, { kept_media_ids, kept_conversation_ids }));
    expect({
      noLapse: await refusal(
        billing.saveLapseChoices(nobody, { kept_media_ids: [], kept_conversation_ids: [] }),
      ),
      fourPhotos: await keep([main!, p2!, p3!, p4!]),
      noMain: await keep([p2!]),
      chat: await keep([main!], [chat]),
      theirs: await keep([main!, theirs!]),
      notMyChat: await keep([main!], [crypto.randomUUID()]),
      // A conversation the member is in but holds no slot for is not an open one to keep.
      slotless: await keep([main!], [slotless]),
      // An active subscription that renews is no lapse coming.
      renewing: await refusal(
        billing.saveLapseChoices(renewing, { kept_media_ids: [], kept_conversation_ids: [] }),
      ),
    }).toEqual({
      noLapse: 'illegal_state',
      fourPhotos: 'validation:out_of_range',
      noMain: 'validation:required',
      chat: 'validation:out_of_range',
      theirs: 'not_found',
      notMyChat: 'not_found',
      slotless: 'not_found',
      renewing: 'illegal_state',
    });
  });

  test('P-1285: a web cancel (status cancelled, ending at the period end) has its lapse to choose for', async () => {
    const lapseAt = new Date(Date.now() + 4 * DAY);
    const { member, subscription } = await lapsingPremium(
      lapseAt,
      false,
      'production',
      false,
      true,
    );
    const before = await billing.readLapseChoices(member);
    expect([before.subscription_id, before.lapse_at, before.to_role]).toEqual([
      subscription,
      lapseAt.toISOString(),
      'ACTIVE',
    ]);
    const [main] = await media(member, 1);
    const saved = await billing.saveLapseChoices(member, {
      kept_media_ids: [main!],
      kept_conversation_ids: [],
    });
    expect(saved.to_role).toBe('ACTIVE');
  });

  test('BL6 in the grace period: the lapse is the grace end, and hide_until still stops 90 days after the save', async () => {
    const graceEnd = new Date(Date.now() + 2 * DAY);
    const { member } = await lapsingPremium(graceEnd, true);
    const [main] = await media(member, 1);
    const saved = await billing.saveLapseChoices(member, {
      kept_media_ids: [main!],
      kept_conversation_ids: [],
    });
    expect(Math.round((Date.parse(saved.hide_until) - graceEnd.getTime()) / DAY)).toBe(88);
    expect(saved.to_role).toBe('ACTIVE');
  });

  test('GAP-MOD10-35: in production a sandbox subscription is no lapse to choose for; elsewhere it is', async () => {
    const { member } = await lapsingPremium(new Date(Date.now() + 4 * DAY), false, 'sandbox');
    const [main] = await media(member, 1);
    const input = { kept_media_ids: [main!], kept_conversation_ids: [] };
    expect({
      production: await refusal(production.saveLapseChoices(member, input)),
      staging: await refusal(billing.saveLapseChoices(member, input)),
    }).toEqual({ production: 'illegal_state', staging: 'ok' });
  });

  test('GD2: a Black Badge member saves NG; a closed market or an unverified member is refused; the Gold step is recorded', async () => {
    const verified = await newMember('GB');
    await setMemberRoleForTest(verified, { role: 'ACTIVE' });
    const basic = await newMember();
    const saved = await billing.saveInternational(verified, ['NG']);
    const steps = await owner<{ flow: string; step: string }[]>`
      SELECT flow::text AS flow, step FROM upgrade_progress WHERE user_id = ${verified}`;
    expect({
      saved,
      steps: [...steps],
      closed: await refusal(billing.saveInternational(verified, ['NG', 'GH'])),
      basic: await refusal(billing.saveInternational(basic, ['NG'])),
      cleared: await billing.saveInternational(verified, []),
    }).toEqual({
      saved: { countries: ['NG'] },
      steps: [{ flow: 'gold', step: 'international' }],
      closed: 'validation:not_allowed',
      basic: 'entitlement',
      cleared: { countries: [] },
    });
  });

  test('P-0922: GET /v1/me/international reads back the saved countries (none: an empty list); an unverified member is refused', async () => {
    const verified = await newMember('GB');
    await setMemberRoleForTest(verified, { role: 'ACTIVE' });
    const basic = await newMember();
    const before = await billing.readInternational(verified);
    await billing.saveInternational(verified, ['NG']);
    const after = await billing.readInternational(verified);
    const steps = await owner<{ step: string }[]>`
      SELECT step FROM upgrade_progress WHERE user_id = ${verified}`;
    expect({
      before,
      after,
      steps: steps.map((row) => row.step),
      basic: await refusal(billing.readInternational(basic)),
    }).toEqual({
      before: { countries: [] },
      after: { countries: ['NG'] },
      steps: ['international'],
      basic: 'entitlement',
    });
  });

  test('P-0922 (review of #894): the PUT and the GET keep the saved order, not the alphabet', async () => {
    const verified = await newMember('GB');
    await setMemberRoleForTest(verified, { role: 'ACTIVE' });
    // Only NG takes international members as seeded. P-0906 (test follow-up for P-0922): a
    // test-only country, XQ (user-assigned, no seed uses it), is created and removed here instead
    // of opening a seeded one, so no other test ever sees a seeded row changed.
    await owner`
      INSERT INTO countries (iso2, name_key, dial_code, allows_international)
      VALUES ('XQ', 'country.xq', '+999', true)`;
    try {
      const saved = await billing.saveInternational(verified, ['XQ', 'NG']);
      const read = await billing.readInternational(verified);
      const reordered = await billing.saveInternational(verified, ['NG', 'XQ']);
      expect({ saved, read, reordered, again: await billing.readInternational(verified) }).toEqual({
        saved: { countries: ['XQ', 'NG'] },
        read: { countries: ['XQ', 'NG'] },
        reordered: { countries: ['NG', 'XQ'] },
        again: { countries: ['NG', 'XQ'] },
      });
    } finally {
      await owner`DELETE FROM international_countries WHERE country = 'XQ'`;
      await owner`DELETE FROM countries WHERE iso2 = 'XQ'`;
    }
  });

  test('P-0938: the member’s own country is refused on its entry and nothing is saved; one saved before is not read back (P-0940)', async () => {
    const home = await newMember(); // users.country NG, the one market open to international members
    await setMemberRoleForTest(home, { role: 'ACTIVE' });
    const problem = await billing.saveInternational(home, ['NG']).catch((e: unknown) => e);
    const details = (problem as { code?: string; details?: { errors?: unknown[] } }).details;
    const nothingSaved = await billing.readInternational(home);
    await owner`
      INSERT INTO international_countries (user_id, country, position) VALUES (${home}, 'NG', 1)`;
    expect({
      code: (problem as { code?: string }).code,
      errors: details?.errors,
      nothingSaved,
      read: await billing.readInternational(home),
    }).toEqual({
      code: 'validation',
      errors: [{ path: 'countries.0', code: 'not_allowed', message: 'NG is your own country' }],
      nothingSaved: { countries: [] },
      // P-0940: the home country is never read back, even one saved before the check.
      read: { countries: [] },
    });
  });

  test('P-0940: a country saved before the member moved there is no longer read back; the saved row stays', async () => {
    const mover = await newMember('GB');
    await setMemberRoleForTest(mover, { role: 'ACTIVE' });
    await billing.saveInternational(mover, ['NG']);
    const before = await billing.readInternational(mover);
    await owner`UPDATE users SET country = 'NG' WHERE id = ${mover}`;
    const after = await billing.readInternational(mover);
    const [stored] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM international_countries WHERE user_id = ${mover}`;
    expect({ before, after, stored: stored!.n }).toEqual({
      before: { countries: ['NG'] },
      after: { countries: [] },
      // The admin member-360 view still shows what is saved (coordinator, 24 Dec 2026).
      stored: 1,
    });
  });

  test('P-0940 (review of #915): a member with no country set still reads back every saved country, from the GET and the PUT', async () => {
    const nowhere = await newMember(null);
    await setMemberRoleForTest(nowhere, { role: 'ACTIVE' });
    const saved = await billing.saveInternational(nowhere, ['NG']);
    expect([saved, await billing.readInternational(nowhere)]).toEqual([
      { countries: ['NG'] },
      { countries: ['NG'] },
    ]);
  });

  test('GD2 grants nothing early: a non-Gold member with saved countries has no international discovery until a Gold role is active', async () => {
    const member = await newMember('GB');
    await setMemberRoleForTest(member, { role: 'ACTIVE' });
    await billing.saveInternational(member, ['NG']);
    const resolver = () =>
      createEntitlementResolver({ source: postgresEntitlementSource(database) });
    const before =
      (await resolver().resolve(member))?.entitlements ?? ({} as Record<string, unknown>);
    await setMemberRoleForTest(member, { role: 'SUPER', plan: 'gold' });
    const after =
      (await resolver().resolve(member))?.entitlements ?? ({} as Record<string, unknown>);
    const [stored] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM international_countries WHERE user_id = ${member}`;
    expect({
      stored: stored!.n,
      before: [before['discovery.international'], before['discovery.international_countries']],
      after: [after['discovery.international'], after['discovery.international_countries']],
    }).toEqual({ stored: 1, before: [false, 0], after: [true, 5] });
  });

  test('GD3: four cards give a tick for gold.briefing_refresh_months; the same version again answers that tick', async () => {
    const member = await newMember();
    await setMemberRoleForTest(member, { role: 'ACTIVE' });
    const first = await billing.acknowledgeBriefing(member, {
      cards_viewed: [1, 2, 3, 4],
      briefing_version: 3,
    });
    const again = await billing.acknowledgeBriefing(member, {
      cards_viewed: [4, 3, 2, 1],
      briefing_version: 3,
    });
    const [months] = await owner<{ m: number }[]>`
      SELECT (value #>> '{}')::int AS m FROM remote_config WHERE key = 'gold.briefing_refresh_months'`;
    const [rows] = await owner<{ n: number; months: number }[]>`
      SELECT count(*)::int AS n,
             max(round(extract(epoch FROM expires_at - acknowledged_at) / 86400 / 30.4))::int AS months
        FROM safety_briefing_acks WHERE user_id = ${member}`;
    expect({
      first: first.briefing_version,
      again: again.acknowledged_at === first.acknowledged_at,
      rows: { ...rows },
      fewer: await refusal(
        billing.acknowledgeBriefing(member, { cards_viewed: [1, 2], briefing_version: 3 }),
      ),
    }).toEqual({
      first: 3,
      again: true,
      rows: { n: 1, months: months!.m },
      fewer: 'validation:required',
    });
  });

  // P-0877 (TRX-652; GAP-MOD10-01): D15's steps and the paywall's pending action, on PostgreSQL.
  /** Another member as discovery shows one: active. */
  const activeMember = async () => {
    const member = await newMember();
    await owner`
      UPDATE users SET status = 'active', first_name = 'Synthetic', onboarding_step = 10
       WHERE id = ${member}`;
    return member;
  };
  const openActions = async (member: string) =>
    (
      await owner<{ gate: string; kind: string; target: string | null; done: boolean }[]>`
        SELECT gate, kind, target_user_id::text AS target, completed_at IS NOT NULL AS done
          FROM pending_actions WHERE user_id = ${member} ORDER BY created_at`
    ).map((row) => ({ ...row }));

  test('P-0877: GET /v1/upgrade for a verified member: the flow’s steps from upgrade_progress, the first not done; an unverified member is refused', async () => {
    const member = await newMember();
    await setMemberRoleForTest(member, { role: 'ACTIVE' });
    await owner`
      INSERT INTO upgrade_progress (user_id, flow, step)
      VALUES (${member}, 'premium', 'lifestyle'), (${member}, 'premium', 'preferences'),
             (${member}, 'gold', 'international')`;
    const premium = await billing.upgrade(member, 'premium', 'app');
    expect([premium.held, premium.steps.map((s) => `${s.step}:${s.done}`), premium.next]).toEqual([
      false,
      ['lifestyle:true', 'career:false', 'preferences:true', 'media:false', 'pay:false'],
      'career',
    ]);
    expect((await billing.upgrade(member, 'gold', 'app')).next).toBe('safety_briefing');
    expect(await refusal(billing.upgrade(await newMember(), 'premium', 'app'))).toBe('entitlement');
  });

  test('P-0926: GET /v1/upgrade gives the plan’s photo and clip slots from role_entitlements (Premium 6 and 3, Gold 20 and 10), held or not', async () => {
    const member = await newMember();
    await setMemberRoleForTest(member, { role: 'ACTIVE' });
    const gold = await newMember();
    await setMemberRoleForTest(gold, { role: 'SUPER' });
    expect({
      premium: (await billing.upgrade(member, 'premium', 'app')).media_limits,
      gold: (await billing.upgrade(member, 'gold', 'app')).media_limits,
      held: (await billing.upgrade(gold, 'gold', 'web')).media_limits,
    }).toEqual({
      premium: { photos: 6, clips: 3 },
      gold: { photos: 20, clips: 10 },
      held: { photos: 20, clips: 10 },
    });
  });

  test('P-0877: POST /v1/pending-actions records the gate’s action; a newer one replaces it; a blocked, inactive or own target is not found', async () => {
    // Active, so naming oneself is refused as oneself, not as an inactive member (review of #861).
    const member = await activeMember();
    await setMemberRoleForTest(member, { role: 'ACTIVE' });
    const zara = await activeMember();
    const saved = await billing.recordPendingAction(member, {
      kind: 'open_chat',
      gate: 'premium',
      target_user_id: zara,
    });
    expect(saved).toMatchObject({ kind: 'open_chat', gate: 'premium', target_user_id: zara });
    await billing.recordPendingAction(member, {
      kind: 'like',
      gate: 'premium',
      target_user_id: zara,
    });
    await billing.recordPendingAction(member, { kind: 'go_international', gate: 'gold' });
    expect(await openActions(member)).toEqual([
      { gate: 'premium', kind: 'like', target: zara, done: false },
      { gate: 'gold', kind: 'go_international', target: null, done: false },
    ]);
    const blocker = await activeMember();
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}, ${member}, 'spec_profile')`;
    const gone = await activeMember();
    await owner`UPDATE users SET status = 'suspended' WHERE id = ${gone}`;
    const ask = (target: string) =>
      refusal(
        billing.recordPendingAction(member, {
          kind: 'open_profile',
          gate: 'premium',
          target_user_id: target,
        }),
      );
    const before = await openActions(member);
    expect([await ask(blocker), await ask(gone), await ask(member)]).toEqual([
      'not_found',
      'not_found',
      'not_found',
    ]);
    // Nothing stored for any of them: the open actions are as they were.
    expect(await openActions(member)).toEqual(before);
  });

  test('P-0877: once the plan is held the open action is delivered once by GET /v1/upgrade; an expired one never is', async () => {
    const member = await newMember();
    await setMemberRoleForTest(member, { role: 'ACTIVE' });
    const zara = await activeMember();
    await billing.recordPendingAction(member, {
      kind: 'open_chat',
      gate: 'premium',
      target_user_id: zara,
    });
    await billing.recordPendingAction(member, {
      kind: 'direct_spec',
      gate: 'gold',
      target_user_id: zara,
    });
    await owner`
      UPDATE pending_actions SET expires_at = now() - interval '1 minute'
       WHERE user_id = ${member} AND gate = 'gold'`;
    await setMemberRoleForTest(member, { role: 'SUPER', plan: 'gold' });
    // P-0919 (GAP-MOD10-110): a web read (the billing web app) shows the action and leaves it
    // open, however often it reads; the app's read then delivers it.
    for (let read = 0; read < 2; read += 1) {
      const web = await billing.upgrade(member, 'premium', 'web');
      expect([web.held, web.pending_action?.kind]).toEqual([true, 'open_chat']);
    }
    expect((await openActions(member)).map((a) => `${a.gate}:${a.done}`)).toEqual([
      'premium:false',
      'gold:false',
    ]);
    const first = await billing.upgrade(member, 'premium', 'app');
    expect([first.held, first.steps, first.pending_action?.kind]).toEqual([true, [], 'open_chat']);
    expect((await billing.upgrade(member, 'premium', 'app')).pending_action).toBeNull();
    expect((await billing.upgrade(member, 'gold', 'app')).pending_action).toBeNull();
    expect((await openActions(member)).map((a) => `${a.gate}:${a.done}`)).toEqual([
      'premium:true',
      'gold:false',
    ]);
  });
});
