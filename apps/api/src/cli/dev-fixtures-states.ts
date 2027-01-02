import {
  createDatabase,
  settleAccountStatus,
  sendIntroMessage,
  unhideProfile,
  withMemberTx,
  type SanctionAccountStatus,
  type Tx,
} from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import { entitlementCacheKey } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import { memberLocalDay, quotaKey } from '../modules/discovery';
import { introPresenceKey, INTRO_PRESENCE_SECONDS } from '../modules/messaging';
import { hashPassword } from '../platform/passwords';
import { userChannel } from '../platform/realtime';
import { seedMember, type SeedIdentity } from './dev-member-seed';
import type { LocalConnections } from './local-tools';

// P-0997 (TRX-772): the states the group B Maestro flows need on top of P-0928's member, each
// with its undo (`cleanStates`, which `dev-fixtures --clean` runs and the journeys runner calls on
// exit). Local only, behind `dev-fixtures`' four guards; config and data rows are written here and
// never in a migration or a seed.
//
// `--standing` is NOT the sanction path (coordinator ruling, 25 Dec 2026): it writes the
// `account_restrictions` row alone, with no `moderation_actions` row (that table is append-only,
// so its row could never be cleaned up), then settles `users.status` as the API does. It is not a
// production shape: no action, no audit, no N21/N36 notice.

/** Visibly made up (the repo is public). */
export const OPEN_GROUP_NAME = 'Dev fixtures open group';
export const HELP_ARTICLE_SLUG = 'dev-fixtures-article';
export const HELP_ARTICLE_TITLE = 'Dev fixtures help article';
export const INTERNATIONAL_COUNTRY = 'GH';
/** The fixture's Spotlight config: a window over the whole day, 60-minute turns. */
export const SPOTLIGHT_CONFIG = {
  peak_window: { start_hour: 0, end_hour: 24 },
  turn_minutes: 60,
} as const;
/** Every helper member's address starts with one of these, then `.<tag>@example.test`. */
export const HELPER_PREFIXES = ['somewhat', 'intro', 'request', 'groupowner'] as const;
export const helperAddress = (prefix: (typeof HELPER_PREFIXES)[number], tag: string) =>
  `${prefix}.${tag}@example.test`;

export const STANDINGS = ['restricted', 'suspended'] as const;
export type Standing = (typeof STANDINGS)[number];
export const PLANS = ['gold'] as const;
/** A suspension's end (the CHECK wants one unless the reason is permanent). */
const SUSPENSION_DAYS = 7;
const STANDING_REASON = 'harassment';

const helperIdentity = (nickname: string): SeedIdentity => ({
  firstName: 'Dev',
  lastName: 'Helper',
  nickname,
  gender: 'woman',
  interestedIn: 'men',
});

const dropEntitlements = (local: LocalConnections, memberId: string) =>
  local.redis.del(entitlementCacheKey(memberId));

/** A verified helper who may react and send (ACTIVE or above): CLASSIC, Premium. */
const seedHelper = async (
  local: LocalConnections,
  address: string,
  nickname: string,
  now: Date,
  role: { role: 'CLASSIC' | 'SUPER'; plan: 'premium' | 'gold' } = {
    role: 'CLASSIC',
    plan: 'premium',
  },
) => {
  const helper = await seedMember(local.member, {
    email: address,
    status: 'active',
    step: 10,
    now,
    identity: helperIdentity(nickname),
  });
  await setMemberRoleForTest(
    helper.memberId,
    { ...role, verified: true, grant: { source: 'admin_comp', plan: role.plan } },
    local.ownerUrl,
  );
  await dropEntitlements(local, helper.memberId);
  return helper.memberId;
};

/** `--plan gold`: SUPER on Gold, verified, through an `admin_comp` grant (a badge would not hold). */
export const seedGold = async (local: LocalConnections, memberId: string) => {
  await setMemberRoleForTest(
    memberId,
    { role: 'SUPER', plan: 'gold', verified: true, grant: { source: 'admin_comp', plan: 'gold' } },
    local.ownerUrl,
  );
  await dropEntitlements(local, memberId);
};

/** `--password <pw>`: the member can sign in by e-mail and password (L1). */
export const seedPassword = async (local: LocalConnections, memberId: string, password: string) => {
  const hash = await hashPassword(password);
  await local.owner`
    INSERT INTO password_credentials (user_id, password_hash, must_change)
    VALUES (${memberId}, ${hash}, false)
    ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, must_change = false,
                                        updated_at = now()`;
};

/**
 * `--billing grace|trialing`, on the member's `dev-fixtures-<id>` sandbox subscription (which
 * `seedBilling` writes first): grace ends in 4 days (BL5's day 4); a trial runs 7 days, with its
 * `trials` row (BL7) and Premium access as the trial grants it.
 */
export const seedBillingStage = async (
  local: LocalConnections,
  memberId: string,
  subscriptionId: string,
  stage: 'grace' | 'trialing',
) => {
  await local.owner.begin(async (tx) => {
    if (stage === 'grace') {
      await tx`
        UPDATE subscriptions SET status = 'grace', grace_ends_at = now() + interval '4 days',
                                 updated_at = now()
         WHERE id = ${subscriptionId}`;
      return;
    }
    await tx`
      UPDATE subscriptions SET status = 'trialing', trial_start = now() - interval '1 day',
                               trial_end = now() + interval '6 days', updated_at = now()
       WHERE id = ${subscriptionId}`;
    await tx`DELETE FROM trials WHERE user_id = ${memberId}`;
    await tx`
      INSERT INTO trials (user_id, identity_key_hash, provider, subscription_id, started_at, ends_at)
      VALUES (${memberId}, ${randomBytes(32)}, 'flutterwave', ${subscriptionId},
              now() - interval '1 day', now() + interval '6 days')`;
  });
  await dropEntitlements(local, memberId);
};

/** `--incoming-somewhat`: a helper sent the member a "somewhat" (D7), through `record_reaction()`. */
export const seedIncomingSomewhat = async (
  local: LocalConnections,
  input: { tag: string; memberId: string; now: Date },
) => {
  const helper = await seedHelper(
    local,
    helperAddress('somewhat', input.tag),
    'DevSomewhat',
    input.now,
  );
  await withMemberTx(local.member, helper, (tx) =>
    tx.execute(sql`
      SELECT * FROM record_reaction(${helper}::uuid, ${input.memberId}::uuid,
                                    'somewhat'::reaction_t, ${randomUUID()}::uuid)`),
  );
  return helper;
};

/**
 * `--intro`: a fresh mutual like (the helper's, then the member's), so its 1-minute intro waits;
 * the helper has it open (their presence mark, `INTRO_PRESENCE_SECONDS`), so the member's open
 * within that time starts it: a real live intro, its clock running (`intro.seconds`).
 */
export const seedIntro = async (
  local: LocalConnections,
  input: { tag: string; memberId: string; now: Date },
) => {
  const helper = await seedHelper(local, helperAddress('intro', input.tag), 'DevIntro', input.now);
  const react = (actor: string, target: string) =>
    withMemberTx(local.member, actor, (tx) =>
      tx.execute<{ o_intro_session_id: string | null }>(sql`
        SELECT o_intro_session_id::text AS o_intro_session_id
          FROM record_reaction(${actor}::uuid, ${target}::uuid, 'like'::reaction_t,
                               ${randomUUID()}::uuid)`),
    );
  await react(helper, input.memberId);
  const [row] = await react(input.memberId, helper);
  const sessionId = row?.o_intro_session_id;
  if (!sessionId) throw new Error('the mutual like made no intro');
  const [session] = await local.owner<{ match: string }[]>`
    SELECT match_id::text AS match FROM intro_sessions WHERE id = ${sessionId}`;
  await withMemberTx(local.member, helper, (tx) =>
    tx.execute(sql`SELECT * FROM open_intro(${sessionId}::uuid, ${helper}::uuid, false)`),
  );
  await local.redis.send('SET', [
    introPresenceKey(sessionId, helper),
    '1',
    'EX',
    String(INTRO_PRESENCE_SECONDS),
  ]);
  return { helper, sessionId, matchId: session!.match };
};

/** `--intro-reply`'s text: visibly made up (the repo is public). */
export const INTRO_REPLY_TEXT = 'Hello from the dev fixtures intro.';

/**
 * P-1228 (TRX-1002) `--intro-reply`: the `--intro` helper of this tag sends their one message into
 * their live intro with the member, through `send_intro_message()` as the API does, and the member
 * is told as the API tells them (`intro.message`, ids only, P-1234). Refused unless that intro is
 * live (the member started it): the journeys runner calls it once D6's clock is running.
 */
export const seedIntroReply = async (
  local: LocalConnections,
  input: { tag: string; memberId: string },
): Promise<string> => {
  const [helper] = await local.owner<{ id: string }[]>`
    SELECT id::text AS id FROM users WHERE lower(email) = ${helperAddress('intro', input.tag)}`;
  if (!helper) throw new Error(`no intro helper for tag ${input.tag}: run --intro first`);
  const [session] = await local.owner<{ id: string }[]>`
    SELECT id::text AS id FROM intro_sessions
     WHERE status = 'live'
       AND ((user_a = ${input.memberId} AND user_b = ${helper.id})
         OR (user_b = ${input.memberId} AND user_a = ${helper.id}))`;
  if (!session) throw new Error('the intro is not live: the member must start it first');
  const sent = await withMemberTx(local.member, helper.id, (tx) =>
    sendIntroMessage(tx, {
      sessionId: session.id,
      senderId: helper.id,
      kind: 'text',
      body: INTRO_REPLY_TEXT,
      mediaId: null,
      durationMs: null,
      safetyVerdict: 'clean',
    }),
  );
  if (!sent.ok) throw new Error(`the intro reply was refused: ${sent.refusal}`);
  await local.redis.send('PUBLISH', [
    userChannel(input.memberId),
    JSON.stringify({ type: 'intro.message', data: { intro_session_id: session.id } }),
  ]);
  return session.id;
};

/**
 * P-1228 (TRX-1002) `--capped`: AS6, the daily spec cap. Premium and Gold have none
 * (`daily_spec_cap()` is NULL), so the member is made verified Free (ACTIVE) as `--plan` changes
 * the plan (`--clean` puts Premium back), and today's `specs_viewed` (the member's local day) is
 * set to that cap; the quota cache key goes, so the deck reads the ledger. The count it replaced
 * is kept (`UNDO`, written once) and `--clean` restores exactly that.
 */
export const seedCapped = async (local: LocalConnections, memberId: string, now: Date) => {
  await setMemberRoleForTest(
    memberId,
    { role: 'ACTIVE', plan: 'free', verified: true },
    local.ownerUrl,
  );
  await dropEntitlements(local, memberId);
  const day = await withMemberTx(local.member, memberId, (tx) => memberLocalDay(tx, memberId, now));
  const [cap] = await local.owner<{ cap: number | null }[]>`
    SELECT daily_spec_cap('ACTIVE'::member_role_t) AS cap`;
  if (cap?.cap === null || cap?.cap === undefined) throw new Error('ACTIVE has no daily spec cap');
  const [before] = await local.owner<{ count: number }[]>`
    SELECT count FROM usage_counters
     WHERE user_id = ${memberId} AND metric = 'specs_viewed' AND period_start = ${day}::date`;
  await keepUndo(local, cappedUndoKey(memberId), { day, count: before?.count ?? null });
  await local.owner`
    INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count, limit_snapshot)
    VALUES (${memberId}, 'specs_viewed', ${day}::date, 'day', ${cap.cap}, ${cap.cap})
    ON CONFLICT (user_id, metric, period_start)
      DO UPDATE SET count = EXCLUDED.count, limit_snapshot = EXCLUDED.limit_snapshot,
                    updated_at = now()`;
  await local.redis.del(quotaKey(memberId, day));
  return { day, cap: cap.cap };
};

/** `--capped`'s undo: today's count as it was (null: no row). */
const restoreCapped = async (local: LocalConnections, memberId: string) => {
  const undo = await takeUndo<{ day: string; count: number | null }>(
    local,
    cappedUndoKey(memberId),
  );
  if (!undo) return false;
  if (undo.count === null) {
    await local.owner`
      DELETE FROM usage_counters
       WHERE user_id = ${memberId} AND metric = 'specs_viewed' AND period_start = ${undo.day}::date`;
  } else {
    await local.owner`
      UPDATE usage_counters SET count = ${undo.count}, updated_at = now()
       WHERE user_id = ${memberId} AND metric = 'specs_viewed' AND period_start = ${undo.day}::date`;
  }
  await local.redis.del(quotaKey(memberId, undo.day));
  await local.redis.del(cappedUndoKey(memberId));
  return true;
};

/** `--request`: a Gold helper's Direct Spec to the member (H7), through `send_direct_spec()`. */
export const seedRequest = async (
  local: LocalConnections,
  input: { tag: string; memberId: string; now: Date },
) => {
  const helper = await seedHelper(
    local,
    helperAddress('request', input.tag),
    'DevRequest',
    input.now,
    {
      role: 'SUPER',
      plan: 'gold',
    },
  );
  await withMemberTx(local.member, helper, (tx) =>
    tx.execute(sql`
      SELECT * FROM send_direct_spec(${helper}::uuid, ${input.memberId}::uuid,
                                     'Hello from the dev fixtures.', NULL::uuid, 0::real, false,
                                     20, 2, 14)`),
  );
  return helper;
};

/**
 * `--warning` (P-1437): one `warn` moderation action on the member by the system, for a local AS1
 * with a warning to appeal. The account stays as it was (a warning restricts nothing). The ledger
 * is append-only (`trg_mod_actions_immutable`), so `--clean` leaves it: a flow that uses it signs
 * in a member of its own.
 */
export const seedWarning = async (local: LocalConnections, memberId: string) => {
  await withOwnerTx(local, async (tx) => {
    await tx.execute(sql`
      INSERT INTO moderation_actions (actor_kind, target_user_id, target_type, target_id, action,
                                      reason_code)
      VALUES ('system', ${memberId}::uuid, 'user', ${memberId}::uuid, 'warn', ${STANDING_REASON})`);
  });
};

/**
 * `--age-check` (P-1438): an open age check on the member (`age_verification_requests`, one open
 * per member), due in 7 days, with no case: the ID screen's "open" state. The account is left as
 * it is; a member of the run's own is expected, as for `--warning`.
 */
export const seedAgeCheck = async (local: LocalConnections, memberId: string) => {
  await withOwnerTx(local, async (tx) => {
    await tx.execute(sql`
      INSERT INTO age_verification_requests (user_id, status, due_at)
      VALUES (${memberId}::uuid, 'open', now() + interval '7 days')
      ON CONFLICT DO NOTHING`);
  });
};

/** `--standing restricted|suspended`: see the header; a suspension also signs out and hides. */
export const seedStanding = async (local: LocalConnections, memberId: string, kind: Standing) => {
  await withOwnerTx(local, async (tx) => {
    const [member] = await tx.execute<{ status: SanctionAccountStatus }>(
      sql`SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid`,
    );
    await tx.execute(sql`
      UPDATE account_restrictions SET lifted_at = now()
       WHERE user_id = ${memberId}::uuid AND lifted_at IS NULL`);
    await tx.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
      VALUES (${memberId}::uuid, ${kind}::restriction_kind_t, 'moderator', ${STANDING_REASON},
              ${kind === 'suspended' ? sql`now() + make_interval(days => ${SUSPENSION_DAYS})` : sql`NULL`})`);
    await settleAccountStatus(tx, memberId, member!.status);
    if (kind === 'suspended') {
      await tx.execute(sql`
        UPDATE sessions SET revoked_at = now(), revoke_reason = 'suspended'
         WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL`);
      await tx.execute(sql`
        UPDATE profiles SET is_hidden = true, hidden_reason = 'suspended'
         WHERE user_id = ${memberId}::uuid AND NOT is_hidden`);
    }
  });
  await dropEntitlements(local, memberId);
};

/**
 * Shared rows (config, a country, an article) are read by everything on the database, the API
 * suites included, so each seed keeps what it replaced in Redis (`UNDO_PREFIX`, written once:
 * the first seed's value is the one to put back) and `--clean` restores exactly that, only when
 * the record is there. A row this tool never changed is never touched by its clean-up.
 */
export const UNDO_PREFIX = 'dev-fixtures:undo:';
const UNDO = {
  spotlight: `${UNDO_PREFIX}spotlight`,
  international: `${UNDO_PREFIX}international`,
  helpArticle: `${UNDO_PREFIX}help-article`,
  scarcity: `${UNDO_PREFIX}scarcity`,
} as const;
/** Per member: `--capped`'s count. */
const cappedUndoKey = (memberId: string) => `${UNDO_PREFIX}capped:${memberId}`;
const keepUndo = (local: LocalConnections, key: string, value: unknown) =>
  local.redis.send('SET', [key, JSON.stringify(value), 'NX']);
const takeUndo = async <T>(local: LocalConnections, key: string): Promise<T | null> => {
  const text = await local.redis.get(key);
  return text === null ? null : (JSON.parse(text) as T);
};

/** `--spotlight`: the config set, and a live turn for the member now (MF6). */
export const seedSpotlight = async (local: LocalConnections, memberId: string) => {
  await local.owner.begin(async (tx) => {
    const keys = Object.keys(SPOTLIGHT_CONFIG).map((key) => `spotlight.${key}`);
    const before = await tx<{ key: string; value: string }[]>`
      SELECT key, value::text AS value FROM remote_config WHERE key = ANY(${keys}::text[])`;
    await keepUndo(
      local,
      UNDO.spotlight,
      Object.fromEntries(before.map((row) => [row.key, row.value])),
    );
    for (const [key, value] of Object.entries(SPOTLIGHT_CONFIG)) {
      await tx`UPDATE remote_config SET value = ${JSON.stringify(value)}::text::jsonb
                WHERE key = ${`spotlight.${key}`}`;
    }
    await tx`DELETE FROM spotlight_rotations WHERE user_id = ${memberId}`;
    await tx`
      INSERT INTO spotlight_rotations (user_id, week_start, turn_no, city_id, starts_at, ends_at,
                                       status, position)
      SELECT ${memberId}, date_trunc('week', now())::date, 1, p.city_id,
             now() - interval '5 minutes', now() + interval '55 minutes', 'live', 1
        FROM profiles p WHERE p.user_id = ${memberId}`;
  });
};

/** The config key `--no-scarcity` sets, and the value it sets. */
export const SCARCITY_KEY = 'discovery.scarcity_threshold';
export const NO_SCARCITY_THRESHOLD = 1;

/**
 * P-1228 (TRX-1002) `--no-scarcity`: ES1, the empty deck. D1 shows the scarcity card instead
 * whenever the city's verified joins this week are below `discovery.scarcity_threshold`, always so
 * on a local stack; at 1 (the least the API reads) the card shows only for a city where nobody
 * joined. A shared row: the value it replaced is kept (`UNDO`, written once) for `--clean`.
 */
export const seedNoScarcity = async (local: LocalConnections) => {
  const [before] = await local.owner<{ value: string }[]>`
    SELECT value::text AS value FROM remote_config WHERE key = ${SCARCITY_KEY}`;
  if (!before) throw new Error(`no ${SCARCITY_KEY} in this database`);
  await keepUndo(local, UNDO.scarcity, before.value);
  await local.owner`
    UPDATE remote_config SET value = ${JSON.stringify(NO_SCARCITY_THRESHOLD)}::text::jsonb
     WHERE key = ${SCARCITY_KEY}`;
};

/** `--international`: GH open to international discovery and a launch market (GD2 lists it). */
export const seedInternational = async (local: LocalConnections) => {
  const [before] = await local.owner<{ allows: boolean; launch: boolean }[]>`
    SELECT allows_international AS allows, is_launch_market AS launch FROM countries
     WHERE iso2 = ${INTERNATIONAL_COUNTRY}`;
  if (!before) throw new Error(`no country ${INTERNATIONAL_COUNTRY} in this database`);
  await keepUndo(local, UNDO.international, before);
  await local.owner`
    UPDATE countries SET allows_international = true, is_launch_market = true
     WHERE iso2 = ${INTERNATIONAL_COUNTRY}`;
};

/** `--help-article`: one published English article in the first category (H1, H2). */
export const seedHelpArticle = async (local: LocalConnections) => {
  const made = await local.owner`
    INSERT INTO help_articles (category_id, slug, locale, title, summary, body_md, status,
                               last_reviewed_at)
    SELECT (SELECT id FROM help_categories ORDER BY sort, id LIMIT 1), ${HELP_ARTICLE_SLUG}, 'en',
           ${HELP_ARTICLE_TITLE}, 'Made up for the dev fixtures.',
           'This article is made up for the dev fixtures.', 'published', now()
    ON CONFLICT (slug, locale) DO NOTHING
    RETURNING id`;
  // Only an article this tool made is deleted by the clean-up.
  if (made.length > 0) await keepUndo(local, UNDO.helpArticle, true);
};

/** Puts back the shared rows the seeds above changed, from their undo records; what it restored. */
export const restoreSharedRows = async (local: LocalConnections): Promise<string[]> => {
  const restored: string[] = [];
  const spotlight = await takeUndo<Record<string, string>>(local, UNDO.spotlight);
  if (spotlight) {
    for (const [key, value] of Object.entries(spotlight)) {
      // `::text::jsonb`: a bare `::jsonb` parameter would store the text as a JSON string.
      await local.owner`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${key}`;
    }
    await local.redis.del(UNDO.spotlight);
    restored.push('spotlight config');
  }
  const international = await takeUndo<{ allows: boolean; launch: boolean }>(
    local,
    UNDO.international,
  );
  if (international) {
    await local.owner`
      UPDATE countries SET allows_international = ${international.allows},
                           is_launch_market = ${international.launch}
       WHERE iso2 = ${INTERNATIONAL_COUNTRY}`;
    await local.redis.del(UNDO.international);
    restored.push(INTERNATIONAL_COUNTRY);
  }
  const scarcity = await takeUndo<string>(local, UNDO.scarcity);
  if (scarcity !== null) {
    await local.owner`
      UPDATE remote_config SET value = ${scarcity}::text::jsonb WHERE key = ${SCARCITY_KEY}`;
    await local.redis.del(UNDO.scarcity);
    restored.push(SCARCITY_KEY);
  }
  if (await takeUndo<boolean>(local, UNDO.helpArticle)) {
    await local.owner`DELETE FROM help_articles WHERE slug = ${HELP_ARTICLE_SLUG} AND locale = 'en'`;
    await local.redis.del(UNDO.helpArticle);
    restored.push('help article');
  }
  return restored;
};

/** `--open-group`: a public group in the member's city, owned by a helper, to find and join. */
export const seedOpenGroup = async (
  local: LocalConnections,
  input: { tag: string; memberId: string; now: Date },
) => {
  const owner = await seedHelper(
    local,
    helperAddress('groupowner', input.tag),
    'DevGroupOwner',
    input.now,
  );
  return local.owner.begin(async (tx) => {
    const [group] = await tx<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, post_rule, guidelines_accepted_at,
                          city_id)
      SELECT ${owner}, ${OPEN_GROUP_NAME}, 'active', 'public', 'premium_plus', now(), p.city_id
        FROM profiles p WHERE p.user_id = ${input.memberId}
      RETURNING id::text AS id`;
    await tx`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${group!.id}, ${owner}, 'owner', 'active', now() - interval '1 hour')`;
    return group!.id;
  });
};

/**
 * A Drizzle transaction on the owner login (local only: `openLocal` checked its URL), so the
 * shared `settleAccountStatus` and `unhideProfile` settle the standing as the API's sanctions do.
 */
const withOwnerTx = async <T>(local: LocalConnections, work: (tx: Tx) => Promise<T>) => {
  const owner = createDatabase({
    url: local.ownerUrl,
    surface: 'worker',
    appEnv: 'local',
    max: 1,
    applicationName: 'dev-fixtures',
  });
  try {
    return await owner.db.transaction(work);
  } finally {
    await owner.close();
  }
};

/**
 * Undoes the member's states (`dev-fixtures --clean`, with `restoreSharedRows`): the plan back
 * to Premium (as P-0928 leaves it), no password, the subscription active, no trial, no standing,
 * no Spotlight turn; the helpers' open group, and their reactions, matches, intros and requests
 * with the member, deleted. Only rows between the member and a helper are touched.
 */
export const cleanStates = async (local: LocalConnections, memberId: string) => {
  const helpers = (
    await local.owner<{ id: string }[]>`
      SELECT id::text AS id FROM users
       WHERE split_part(lower(email), '.', 1) = ANY(${[...HELPER_PREFIXES]}::text[])
         AND lower(email) ~ '^[a-z]+\.[a-z0-9]{1,12}@example\.test$'`
  ).map((row) => row.id);
  await withOwnerTx(local, async (tx) => {
    const [member] = await tx.execute<{ status: SanctionAccountStatus }>(
      sql`SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid`,
    );
    await tx.execute(sql`
      UPDATE account_restrictions SET lifted_at = now()
       WHERE user_id = ${memberId}::uuid AND lifted_at IS NULL`);
    if (member) await settleAccountStatus(tx, memberId, member.status);
    await unhideProfile(tx, memberId, 'suspended');
  });
  await local.owner.begin(async (tx) => {
    await tx`DELETE FROM password_credentials WHERE user_id = ${memberId}`;
    await tx`DELETE FROM trials WHERE user_id = ${memberId}`;
    await tx`
      UPDATE subscriptions SET status = 'active', grace_ends_at = NULL, trial_start = NULL,
                               trial_end = NULL, updated_at = now()
       WHERE user_id = ${memberId} AND provider_subscription_id = ${`dev-fixtures-${memberId}`}`;
    await tx`DELETE FROM spotlight_rotations WHERE user_id = ${memberId}`;
    if (helpers.length > 0) {
      await tx`DELETE FROM groups
                WHERE owner_id = ANY(${helpers}::uuid[]) AND name = ${OPEN_GROUP_NAME}`;
      await tx`DELETE FROM conversations
                WHERE (user_a = ${memberId} AND user_b = ANY(${helpers}::uuid[]))
                   OR (user_b = ${memberId} AND user_a = ANY(${helpers}::uuid[]))`;
      await tx`DELETE FROM matches
                WHERE (user_a = ${memberId} AND user_b = ANY(${helpers}::uuid[]))
                   OR (user_b = ${memberId} AND user_a = ANY(${helpers}::uuid[]))`;
      await tx`DELETE FROM reactions
                WHERE (actor_id = ${memberId} AND target_id = ANY(${helpers}::uuid[]))
                   OR (target_id = ${memberId} AND actor_id = ANY(${helpers}::uuid[]))`;
    }
  });
  // P-1228: `--capped`'s count put back (its role goes back to Premium just below).
  const capped = await restoreCapped(local, memberId);
  await setMemberRoleForTest(
    memberId,
    { role: 'CLASSIC', plan: 'premium', verified: true, grant: { source: 'badge' } },
    local.ownerUrl,
  );
  await local.owner`
    DELETE FROM entitlement_grants WHERE user_id = ${memberId} AND source = 'admin_comp'`;
  await dropEntitlements(local, memberId);
  return { helpers: helpers.length, capped };
};
