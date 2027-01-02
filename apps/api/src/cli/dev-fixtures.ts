import { assertAppEnv, withMemberTx, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import { entitlementCacheKey } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { mediaTx } from '../modules/member-profile';
import { handoffLink, seedMember, type SeedIdentity } from './dev-member-seed';
import {
  STANDINGS,
  cleanStates,
  NO_SCARCITY_THRESHOLD,
  restoreSharedRows,
  SCARCITY_KEY,
  seedBillingStage,
  seedCapped,
  seedGold,
  seedHelpArticle,
  seedIncomingSomewhat,
  seedInternational,
  seedIntro,
  seedIntroReply,
  seedNoScarcity,
  seedOpenGroup,
  seedPassword,
  seedRequest,
  seedSpotlight,
  seedStanding,
  seedWarning,
  seedAgeCheck,
  type Standing,
} from './dev-fixtures-states';
import { isExampleTestAddress } from './local-only';
import {
  consoleIo,
  createLocalSender,
  liveConversation,
  memberIdOf,
  openLocal,
  type Io,
  type LocalConnections,
} from './local-tools';

// A developer tool, local only (P-0928, TRX-703): the rows the signed-in Maestro flows need on
// top of P-0667's member. It writes, or reuses:
//
// - the member (`--member`, default dev.member@example.test) and a partner
//   (`--partner`, default dev.partner@example.test), both active, Premium and verified, so the
//   chat and group sends are allowed (`chat.full`, `groups.post`), the member with D1's first-run
//   tips already seen;
// - a mutual match and its open 1:1 conversation, with one message from the partner;
// - an active group the member owns and the partner has joined, with one message from the
//   partner.
//
// Support chat (H1B) needs nothing: its ticket is opened by the first message.
//
// P-0973 (TRX-748), for the D1, D7, D4 and PM1 flows, each run under its own `--tag`:
// `--candidates <n>` writes n members the member's D1 deck can show (active women interested in
// men, in Lagos, each with an approved main photo); `--incoming-like` writes one more who has
// liked the member (D7); `--photos <n>` gives the member n approved photo slots (PM1).
//
//   bun --env-file=<local env> src/cli/dev-fixtures.ts [--member a@example.test] [--partner b@example.test]
//
// It refuses unless APP_ENV=local, every database and Redis URL it uses names this machine, the
// database itself reports a local app_env(), and both addresses are under @example.test (the
// guards of `local-only.ts`). Like `dev-member-seed` it prints one line on stdout, the member's
// session link, and nothing else carries the token. The ids it wrote go to stderr.

export const DEFAULT_MEMBER = 'dev.member@example.test';
export const DEFAULT_PARTNER = 'dev.partner@example.test';
/** Visibly made up (the repo is public). */
export const FIXTURE_GROUP_NAME = 'Dev fixtures group';
const FIRST_CHAT_MESSAGE = 'Hello from the dev fixtures.';
const FIRST_GROUP_MESSAGE = 'Welcome to the dev fixtures group.';

const USAGE =
  'usage: dev-fixtures [--member <address>@example.test] [--partner <address>@example.test] [--billing active|cancelled|grace|trialing] [--pending-media | --photos 2..6] [--plan gold | --capped] [--no-scarcity] [--password <8-64 chars>] [--standing restricted|suspended] [--warning] [--age-check] [--spotlight] [--international] [--help-article] [--tag <a-z0-9, 1-12> [--candidates 1..10] [--incoming-like] [--incoming-somewhat] [--intro] [--intro-reply] [--request] [--open-group]] | --clean';

/** P-0997: `--billing grace|trialing` start from P-0931's active plan. */
export const BILLING_STAGES = ['grace', 'trialing'] as const;
/** A made-up local password, for `--password`'s length check. */
export const PASSWORD_LENGTH = { min: 8, max: 64 } as const;

/** A run's tag names its candidates' addresses, so each run's deck holds members never seen. */
export const TAG_PATTERN = /^[a-z0-9]{1,12}$/;
export const MAX_CANDIDATES = 10;
export const PHOTO_RANGE = { min: 2, max: 6 } as const;

/** The candidates' addresses, from the run's tag. */
export const candidateAddress = (tag: string, n: number) => `cand${n}.${tag}@example.test`;
export const likerAddress = (tag: string) => `liker.${tag}@example.test`;

/** What a candidate says about herself: visibly made up, and someone the member's deck shows. */
const candidateIdentity = (nickname: string): SeedIdentity => ({
  firstName: 'Dev',
  lastName: 'Candidate',
  nickname,
  gender: 'woman',
  interestedIn: 'men',
});

/**
 * P-0948: two photo slots for the member, rows only (no file: a local stack has no media storage,
 * and the app draws a slot without a URL as a placeholder), the second hidden as an upgrade flow
 * leaves an upload above the current cap (`pending_upgrade`, P-0886), so P4/GD4 and PM1 show the
 * "Visible once you upgrade" badge. A member who already has slots is left as they are. The real
 * upload path waits for a hosted run.
 */
export const seedPendingMedia = async (local: LocalConnections, memberId: string) => {
  const [existing] = await local.owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM profile_media WHERE user_id = ${memberId}`;
  if ((existing?.n ?? 0) > 0) return false;
  // The assets are made by the upload URL's own writer (media_assets has one, GAP-MOD08-58), as
  // the member's two uploads; with no media storage here, they are then set as media.process
  // would leave an approved photo.
  const ids = await withMemberTx(local.member, memberId, async (tx) => {
    const media = mediaTx(tx, memberId);
    const made: string[] = [];
    for (let n = 0; n < 2; n += 1) {
      const asset = await media.insertUpload({
        kind: 'photo',
        mimeType: 'image/jpeg',
        bytes: 1,
        sha256: randomBytes(32).toString('hex'),
        upgradePlan: null,
      });
      made.push(asset.id);
    }
    return made;
  });
  await local.owner.begin(async (tx) => {
    await tx`
      UPDATE media_assets SET status = 'active', face_match = 'match', moderation_status = 'approved'
       WHERE id = ANY(${ids}::uuid[])`;
    await tx`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${memberId}, ${ids[0]!}, 'photo', 1, true)`;
    await tx`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason,
                                 hidden_until)
      VALUES (${memberId}, ${ids[1]!}, 'photo', 2, false, 'pending_upgrade',
              now() + interval '30 days')`;
  });
  return true;
};

/**
 * P-0973: `count` approved, visible photo slots for a member who has none, the first main; rows
 * only, as `seedPendingMedia` writes them. A member who already has slots is left as they are.
 */
export const seedPhotos = async (local: LocalConnections, memberId: string, count: number) => {
  const [existing] = await local.owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM profile_media WHERE user_id = ${memberId}`;
  if ((existing?.n ?? 0) > 0) return false;
  const ids = await withMemberTx(local.member, memberId, async (tx) => {
    const media = mediaTx(tx, memberId);
    const made: string[] = [];
    for (let n = 0; n < count; n += 1) {
      const asset = await media.insertUpload({
        kind: 'photo',
        mimeType: 'image/jpeg',
        bytes: 1,
        sha256: randomBytes(32).toString('hex'),
        upgradePlan: null,
      });
      made.push(asset.id);
    }
    return made;
  });
  await local.owner.begin(async (tx) => {
    await tx`
      UPDATE media_assets SET status = 'active', face_match = 'match', moderation_status = 'approved'
       WHERE id = ANY(${ids}::uuid[])`;
    for (const [index, id] of ids.entries()) {
      await tx`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        VALUES (${memberId}, ${id}, 'photo', ${index + 1}, ${index === 0})`;
    }
  });
  return true;
};

/** P-0973: the run's D1 candidates, each active with a main photo; their ids. */
export const seedCandidates = async (
  local: LocalConnections,
  input: { tag: string; count: number; now: Date },
): Promise<string[]> => {
  const ids: string[] = [];
  for (let n = 1; n <= input.count; n += 1) {
    const candidate = await seedMember(local.member, {
      email: candidateAddress(input.tag, n),
      status: 'active',
      step: 10,
      now: input.now,
      identity: candidateIdentity(`DevCandidate${n}`),
    });
    await seedPhotos(local, candidate.memberId, 1);
    ids.push(candidate.memberId);
  }
  return ids;
};

/** P-0973: one more candidate, who has liked the member (D7), through `record_reaction()`. */
export const seedIncomingLike = async (
  local: LocalConnections,
  input: { tag: string; memberId: string; now: Date },
): Promise<string> => {
  const liker = await seedMember(local.member, {
    email: likerAddress(input.tag),
    status: 'active',
    step: 10,
    now: input.now,
    identity: candidateIdentity('DevLiker'),
  });
  await seedPhotos(local, liker.memberId, 1);
  // Only a verified member may like ("verification required to like").
  await makePremium(local, liker.memberId);
  await withMemberTx(local.member, liker.memberId, (tx) =>
    tx.execute(sql`
      SELECT * FROM record_reaction(${liker.memberId}::uuid, ${input.memberId}::uuid,
                                    'like'::reaction_t, ${randomUUID()}::uuid)`),
  );
  return liker.memberId;
};

/**
 * P-0931's billing state for BL1/BL2 and the BL6 path: `active`, a web (Flutterwave-billed)
 * Premium plan renewing in 30 days; `cancelled`, the same plan set to end then, so a lapse is
 * coming (BL1's link to BL6 shows). Both with a purchase and a renewal in the history. Written in
 * the `sandbox` billing environment, which only a non-production API reads.
 */
export const BILLING_STATES = ['active', 'cancelled'] as const;
export type BillingState = (typeof BILLING_STATES)[number];

/** Writes or updates the member's sandbox subscription and its two payments. */
export const seedBilling = async (
  local: LocalConnections,
  memberId: string,
  state: BillingState,
): Promise<string> => {
  const cancel = state === 'cancelled';
  const ref = `dev-fixtures-${memberId}`;
  return local.owner.begin(async (tx) => {
    const [existing] = await tx<{ id: string }[]>`
      SELECT id::text AS id FROM subscriptions
       WHERE user_id = ${memberId} AND provider_subscription_id = ${ref}`;
    if (existing) {
      await tx`
        UPDATE subscriptions
           SET status = 'active', cancel_at_period_end = ${cancel},
               current_period_end = now() + interval '30 days', updated_at = now()
         WHERE id = ${existing.id}`;
      return existing.id;
    }
    const [price] = await tx<{ id: string; product_id: number; cents: number }[]>`
      SELECT pr.id::text AS id, pr.product_id, pr.amount_usd_cents AS cents
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave'
       ORDER BY pr.version DESC LIMIT 1`;
    if (!price) throw new Error('no premium_monthly Flutterwave price in this database');
    const [sub] = await tx<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 cancel_at_period_end)
      VALUES (${memberId}, 'premium', ${price.id}, 'flutterwave', ${ref}, 'sandbox', 'active',
              now() - interval '1 day', now() + interval '30 days', ${cancel})
      RETURNING id::text AS id`;
    for (const [kind, ago] of [
      ['purchase', '31 days'],
      ['renewal', '1 day'],
    ] as const) {
      await tx`
        INSERT INTO transactions (user_id, subscription_id, product_id, price_id, provider,
                                  provider_transaction_id, idempotency_key, kind, status,
                                  amount_usd_cents, payment_method, environment, occurred_at)
        VALUES (${memberId}, ${sub!.id}, ${price.product_id}, ${price.id}, 'flutterwave',
                ${`${ref}-${kind}`}, ${`${ref}-${kind}`}, ${kind}::transaction_kind_t, 'succeeded',
                ${price.cents}, 'card', 'sandbox', now() - ${ago}::interval)`;
    }
    return sub!.id;
  });
};

export interface Fixtures {
  memberId: string;
  partnerId: string;
  conversationId: string;
  groupId: string;
  refreshToken: string;
  created: { conversation: boolean; group: boolean };
}

/** Premium and verified, so `chat.full` and `groups.post` hold; the cached entitlements go. */
const makePremium = async (local: LocalConnections, memberId: string) => {
  const [row] = await local.owner<{ role: string }[]>`
    SELECT role::text AS role FROM users WHERE id = ${memberId}`;
  if (row?.role === 'CLASSIC' || row?.role === 'SUPER') return;
  await setMemberRoleForTest(
    memberId,
    { role: 'CLASSIC', plan: 'premium', verified: true, grant: { source: 'badge' } },
    local.ownerUrl,
  );
  await local.redis.del(entitlementCacheKey(memberId));
};

/**
 * D1's first-run tips are marked seen, so a flow starts on D1 itself rather than under the
 * coach sheet (a member who finished them looks the same).
 */
const tipsDone = async (local: LocalConnections, memberId: string) => {
  await local.owner`
    INSERT INTO user_settings (user_id, coach_tips_done_at) VALUES (${memberId}, now())
    ON CONFLICT (user_id) DO UPDATE
      SET coach_tips_done_at = COALESCE(user_settings.coach_tips_done_at, now())`;
};

/** Writes or reuses every fixture; the member's new session token comes back. */
export const seedFixtures = async (
  local: LocalConnections,
  input: { member: string; partner: string; now: Date },
): Promise<Fixtures> => {
  const seeded = await seedMember(local.member, {
    email: input.member,
    status: 'active',
    step: 10,
    now: input.now,
  });
  const partner = await seedMember(local.member, {
    email: input.partner,
    status: 'active',
    step: 10,
    now: input.now,
  });
  const memberId = seeded.memberId;
  const partnerId = partner.memberId;
  await makePremium(local, memberId);
  await makePremium(local, partnerId);
  await tipsDone(local, memberId);

  // The match and its conversation, as a mutual like and the intro's "keep" leave them.
  let conversationId = await liveConversation(local.owner, memberId, partnerId);
  const newConversation = conversationId === null;
  if (conversationId === null) {
    const [low, high] = memberId < partnerId ? [memberId, partnerId] : [partnerId, memberId];
    conversationId = await local.owner.begin(async (tx) => {
      const [match] = await tx<{ id: string }[]>`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${low}, ${high}, 'match', now() + interval '1 day')
        RETURNING id::text AS id`;
      const [conversation] = await tx<{ id: string }[]>`
        INSERT INTO conversations (kind, user_a, user_b, match_id, state, last_message_at)
        VALUES ('match', ${low}, ${high}, ${match!.id}, 'open', now())
        RETURNING id::text AS id`;
      await tx`
        INSERT INTO conversation_participants (conversation_id, user_id)
        VALUES (${conversation!.id}, ${low}), (${conversation!.id}, ${high})`;
      return conversation!.id;
    });
    // Through the API's own send, as the app would (it also announces it on the sockets).
    const sender = await createLocalSender(local);
    await sender.send(
      partnerId,
      conversationId,
      { client_msg_id: randomUUID(), kind: 'text', body: FIRST_CHAT_MESSAGE },
      'en',
    );
  }

  // The group the member owns, which the partner has joined.
  const [existingGroup] = await local.owner<{ id: string }[]>`
    SELECT id::text AS id FROM groups
     WHERE owner_id = ${memberId} AND name = ${FIXTURE_GROUP_NAME} AND status = 'active'
     LIMIT 1`;
  let groupId = existingGroup?.id ?? null;
  const newGroup = groupId === null;
  if (groupId === null) {
    groupId = await local.owner.begin(async (tx) => {
      const [group] = await tx<{ id: string }[]>`
          INSERT INTO groups (owner_id, name, status, join_rule, post_rule, guidelines_accepted_at)
          VALUES (${memberId}, ${FIXTURE_GROUP_NAME}, 'active', 'public', 'premium_plus', now())
          RETURNING id::text AS id`;
      await tx`
          INSERT INTO group_members (group_id, user_id, role, status, joined_at)
          VALUES (${group!.id}, ${memberId}, 'owner', 'active', now() - interval '1 hour'),
                 (${group!.id}, ${partnerId}, 'member', 'active', now() - interval '1 hour')`;
      await tx`UPDATE groups SET member_count = member_count + 1 WHERE id = ${group!.id}`;
      return group!.id;
    });
    await withMemberTx(local.member, partnerId, (tx) =>
      tx.execute(sql`
        SELECT * FROM send_group_message(${partnerId}::uuid, ${groupId}::uuid,
                                         ${randomUUID()}::uuid, ${FIRST_GROUP_MESSAGE},
                                         NULL::uuid, '{}'::text[])`),
    );
  }

  return {
    memberId,
    partnerId,
    conversationId,
    groupId,
    refreshToken: seeded.refreshToken,
    created: { conversation: newConversation, group: newGroup },
  };
};

/** The whole command; returns the exit code (0 done, 1 refused, 2 wrong arguments). */
export const runDevFixtures = async (
  argv: string[],
  source: Record<string, string | undefined> = process.env,
  io: Io = consoleIo,
  now: () => Date = () => new Date(),
  reportedEnv: (database: Database) => Promise<string> = assertAppEnv,
): Promise<number> => {
  let values: {
    member?: string;
    partner?: string;
    billing?: string;
    'pending-media'?: boolean;
    photos?: string;
    tag?: string;
    candidates?: string;
    'incoming-like'?: boolean;
    plan?: string;
    password?: string;
    standing?: string;
    warning?: boolean;
    'age-check'?: boolean;
    spotlight?: boolean;
    international?: boolean;
    'help-article'?: boolean;
    'incoming-somewhat'?: boolean;
    intro?: boolean;
    request?: boolean;
    'open-group'?: boolean;
    capped?: boolean;
    'no-scarcity'?: boolean;
    'intro-reply'?: boolean;
    clean?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        member: { type: 'string', default: DEFAULT_MEMBER },
        partner: { type: 'string', default: DEFAULT_PARTNER },
        billing: { type: 'string' },
        'pending-media': { type: 'boolean' },
        photos: { type: 'string' },
        tag: { type: 'string' },
        candidates: { type: 'string' },
        'incoming-like': { type: 'boolean' },
        plan: { type: 'string' },
        password: { type: 'string' },
        standing: { type: 'string' },
        warning: { type: 'boolean' },
        'age-check': { type: 'boolean' },
        spotlight: { type: 'boolean' },
        international: { type: 'boolean' },
        'help-article': { type: 'boolean' },
        'incoming-somewhat': { type: 'boolean' },
        intro: { type: 'boolean' },
        request: { type: 'boolean' },
        'open-group': { type: 'boolean' },
        capped: { type: 'boolean' },
        'no-scarcity': { type: 'boolean' },
        'intro-reply': { type: 'boolean' },
        clean: { type: 'boolean' },
      },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const member = values.member?.trim() ?? '';
  const partner = values.partner?.trim() ?? '';
  for (const address of [member, partner]) {
    if (!isExampleTestAddress(address)) {
      io.err(`refused: ${address || 'no address'} is not an @example.test address\n${USAGE}`);
      return 2;
    }
  }
  const billing = values.billing;
  if (
    billing !== undefined &&
    ![...BILLING_STATES, ...BILLING_STAGES].includes(billing as BillingState)
  ) {
    io.err(`refused: --billing takes active, cancelled, grace or trialing\n${USAGE}`);
    return 2;
  }
  if (member.toLowerCase() === partner.toLowerCase()) {
    io.err(`refused: --member and --partner must differ\n${USAGE}`);
    return 2;
  }
  const whole = (text: string | undefined, min: number, max: number) =>
    text !== undefined && /^\d{1,2}$/.test(text) && Number(text) >= min && Number(text) <= max
      ? Number(text)
      : null;
  const photos =
    values.photos === undefined ? 0 : whole(values.photos, PHOTO_RANGE.min, PHOTO_RANGE.max);
  if (photos === null || (photos > 0 && values['pending-media'])) {
    io.err(
      `refused: --photos takes ${PHOTO_RANGE.min}..${PHOTO_RANGE.max}, and not with --pending-media\n${USAGE}`,
    );
    return 2;
  }
  const candidates =
    values.candidates === undefined ? 0 : whole(values.candidates, 1, MAX_CANDIDATES);
  if (candidates === null) {
    io.err(`refused: --candidates takes 1..${MAX_CANDIDATES}\n${USAGE}`);
    return 2;
  }
  const tag = values.tag;
  const needsTag =
    candidates > 0 ||
    Boolean(
      values['incoming-like'] ||
      values['incoming-somewhat'] ||
      values.intro ||
      values.request ||
      values['intro-reply'] ||
      values['open-group'],
    );
  if ((needsTag && tag === undefined) || (tag !== undefined && !TAG_PATTERN.test(tag))) {
    io.err(
      `refused: --candidates, --incoming-like, --incoming-somewhat, --intro, --intro-reply, --request and --open-group need --tag (a-z, 0-9, 1 to 12)\n${USAGE}`,
    );
    return 2;
  }
  if (values.plan !== undefined && values.plan !== 'gold') {
    io.err(`refused: --plan takes gold\n${USAGE}`);
    return 2;
  }
  if (values.capped && values.plan !== undefined) {
    io.err(`refused: --capped makes the member Free, so not with --plan\n${USAGE}`);
    return 2;
  }
  const password = values.password;
  if (
    password !== undefined &&
    (password.length < PASSWORD_LENGTH.min || password.length > PASSWORD_LENGTH.max)
  ) {
    io.err(
      `refused: --password takes ${PASSWORD_LENGTH.min} to ${PASSWORD_LENGTH.max} characters\n${USAGE}`,
    );
    return 2;
  }
  const standing = values.standing;
  if (standing !== undefined && !(STANDINGS as readonly string[]).includes(standing)) {
    io.err(`refused: --standing takes restricted or suspended\n${USAGE}`);
    return 2;
  }
  if (
    values.clean &&
    argv.some((arg) => !/^--(clean|member|partner)\b/.test(arg) && arg.startsWith('--'))
  ) {
    io.err(`refused: --clean takes only --member and --partner\n${USAGE}`);
    return 2;
  }

  const local = await openLocal(source, 'dev-fixtures', reportedEnv);
  if ('refusal' in local) {
    io.err(local.refusal);
    return 1;
  }
  try {
    if (values.clean) {
      // P-0997: every state this command writes, undone (the member and partner stay, as P-0928
      // leaves them).
      const memberId = await memberIdOf(local.member, member);
      if (memberId === null) {
        const restored = await restoreSharedRows(local);
        io.err(`clean: no member ${member}; restored: ${restored.join(', ') || 'nothing shared'}`);
        return 0;
      }
      const restored = await restoreSharedRows(local);
      const cleaned = await cleanStates(local, memberId);
      io.err(
        `clean: ${member} ${memberId}; rows with ${cleaned.helpers} helpers removed; ` +
          (cleaned.capped ? 'capped count restored; ' : '') +
          `restored: ${restored.join(', ') || 'nothing shared'}`,
      );
      return 0;
    }
    const fixtures = await seedFixtures(local, { member, partner, now: now() });
    io.out(handoffLink(fixtures.refreshToken));
    io.err(`member ${member} ${fixtures.memberId}; partner ${partner} ${fixtures.partnerId}`);
    io.err(
      `conversation ${fixtures.conversationId}${fixtures.created.conversation ? ' (new)' : ''}; ` +
        `group ${fixtures.groupId}${fixtures.created.group ? ' (new)' : ''}`,
    );
    if (values['pending-media']) {
      const added = await seedPendingMedia(local, fixtures.memberId);
      io.err(added ? 'media: two photo slots, the second waiting for the plan' : 'media: kept');
    }
    if (photos > 0) {
      const added = await seedPhotos(local, fixtures.memberId, photos);
      io.err(added ? `media: ${photos} photo slots` : 'media: kept');
    }
    if (tag !== undefined && candidates > 0) {
      const ids = await seedCandidates(local, { tag, count: candidates, now: now() });
      io.err(`candidates ${ids.join(',')}`);
    }
    if (tag !== undefined && values['incoming-like']) {
      const liker = await seedIncomingLike(local, { tag, memberId: fixtures.memberId, now: now() });
      io.err(`liker ${liker}`);
    }
    if (billing) {
      const stage = (BILLING_STAGES as readonly string[]).includes(billing);
      const subscription = await seedBilling(
        local,
        fixtures.memberId,
        stage ? 'active' : (billing as BillingState),
      );
      if (stage) {
        await seedBillingStage(
          local,
          fixtures.memberId,
          subscription,
          billing as 'grace' | 'trialing',
        );
      }
      // A plan change is an entitlements change: drop the cached set (as the signal does).
      await local.redis.del(entitlementCacheKey(fixtures.memberId));
      io.err(`billing ${billing}: subscription ${subscription}`);
    }
    // P-0997's states (dev-fixtures-states.ts); `--clean` undoes each.
    const memberId = fixtures.memberId;
    if (values.plan === 'gold') {
      await seedGold(local, memberId);
      io.err('plan: gold');
    }
    if (password !== undefined) {
      await seedPassword(local, memberId, password);
      io.err('password: set');
    }
    if (values.spotlight) {
      await seedSpotlight(local, memberId);
      io.err('spotlight: config set, a live turn');
    }
    if (values.international) {
      await seedInternational(local);
      io.err('international: GH open');
    }
    if (values['help-article']) {
      await seedHelpArticle(local);
      io.err('help: one published article');
    }
    if (tag !== undefined && values['incoming-somewhat']) {
      io.err(`somewhat from ${await seedIncomingSomewhat(local, { tag, memberId, now: now() })}`);
    }
    if (tag !== undefined && values.intro) {
      const intro = await seedIntro(local, { tag, memberId, now: now() });
      io.err(`intro ${intro.sessionId} match ${intro.matchId} with ${intro.helper}`);
    }
    // P-1228 (TRX-1002): `--intro-reply` needs the `--intro` of this tag live (the member started it).
    if (tag !== undefined && values['intro-reply']) {
      io.err(`intro reply in ${await seedIntroReply(local, { tag, memberId })}`);
    }
    if (values.capped) {
      const capped = await seedCapped(local, memberId, now());
      io.err(`capped: verified Free, ${capped.cap} specs viewed on ${capped.day}`);
    }
    if (values['no-scarcity']) {
      await seedNoScarcity(local);
      io.err(`no scarcity: ${SCARCITY_KEY} = ${NO_SCARCITY_THRESHOLD}`);
    }
    if (tag !== undefined && values.request) {
      io.err(`request from ${await seedRequest(local, { tag, memberId, now: now() })}`);
    }
    if (tag !== undefined && values['open-group']) {
      io.err(`open group ${await seedOpenGroup(local, { tag, memberId, now: now() })}`);
    }
    // P-1437: a warning on the member, for AS1's warnings. `moderation_actions` is append-only, so
    // --clean cannot take it back: use a member of the run's own for it.
    if (values.warning) {
      await seedWarning(local, memberId);
      io.err('warning: one warn action (append-only: --clean leaves it)');
    }
    // P-1438: an open age check (rule 19) on the member, due in a week, for the ID screen.
    if (values['age-check']) {
      await seedAgeCheck(local, memberId);
      io.err('age check: open, due in 7 days');
    }
    // Last: a suspension signs the member out, so the link above is for the sign-in path.
    if (standing !== undefined) {
      await seedStanding(local, memberId, standing as Standing);
      io.err(`standing: ${standing} (fixture only: no moderation action)`);
    }
    return 0;
  } finally {
    await local.close();
  }
};

if (import.meta.main) process.exit(await runDevFixtures(Bun.argv.slice(2)));
