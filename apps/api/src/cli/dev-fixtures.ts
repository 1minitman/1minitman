import { assertAppEnv, withMemberTx, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import { entitlementCacheKey } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { handoffLink, seedMember } from './dev-member-seed';
import { isExampleTestAddress } from './local-only';
import {
  consoleIo,
  createLocalSender,
  liveConversation,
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
  'usage: dev-fixtures [--member <address>@example.test] [--partner <address>@example.test]';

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
  let values: { member?: string; partner?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        member: { type: 'string', default: DEFAULT_MEMBER },
        partner: { type: 'string', default: DEFAULT_PARTNER },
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
  if (member.toLowerCase() === partner.toLowerCase()) {
    io.err(`refused: --member and --partner must differ\n${USAGE}`);
    return 2;
  }

  const local = await openLocal(source, 'dev-fixtures', reportedEnv);
  if ('refusal' in local) {
    io.err(local.refusal);
    return 1;
  }
  try {
    const fixtures = await seedFixtures(local, { member, partner, now: now() });
    io.out(handoffLink(fixtures.refreshToken));
    io.err(`member ${member} ${fixtures.memberId}; partner ${partner} ${fixtures.partnerId}`);
    io.err(
      `conversation ${fixtures.conversationId}${fixtures.created.conversation ? ' (new)' : ''}; ` +
        `group ${fixtures.groupId}${fixtures.created.group ? ' (new)' : ''}`,
    );
    return 0;
  } finally {
    await local.close();
  }
};

if (import.meta.main) process.exit(await runDevFixtures(Bun.argv.slice(2)));
