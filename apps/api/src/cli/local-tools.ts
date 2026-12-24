import { ServerFrameSchema } from '@1minitman/contracts';
import { createDatabase, type Database } from '@1minitman/db';
import { createEntitlementResolver } from '@1minitman/entitlements';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { loadEnv } from '../config/env';
import { postgresEntitlementSource, redisEntitlementCache } from '../modules/member-identity';
import {
  createMessageSender,
  nullChatSigner,
  postgresChatReader,
  postgresSendStore,
} from '../modules/messaging';
import { postgresAbuseRuleEvaluator } from '../modules/safety';
import { createLogger } from '../platform/logger';
import {
  checkRateLimit,
  createPolicyStore,
  createRedisRateLimiter,
  postgresPolicySource,
} from '../platform/rate-limit';
import { userChannel } from '../platform/realtime/channels';
import { appEnvRefusal, nonLocalDatabase, reportedEnvRefusal } from './local-only';

// What the P-0928 developer tools (`dev-fixtures`, `dev-send`) share: the local-only opening and
// the chat send through the API's own service, so a message from a tool is written and announced
// exactly as one from the app (`send_message()`, then `message.new` on each member's Redis
// channel, which every running API instance delivers to its sockets).

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}
export const consoleIo: Io = { out: console.log, err: console.error };

/** Why one of the URLs a local tool uses is not on this machine, or null when all are. */
export const nonLocalUrls = (urls: Readonly<Record<string, string | undefined>>) => {
  for (const [name, url] of Object.entries(urls)) {
    if (!url) return `${name} is not set`;
    const remote = nonLocalDatabase(url, name);
    if (remote) return remote;
  }
  return null;
};

export interface LocalConnections {
  member: Database;
  /**
   * The owner login (`DATABASE_MIGRATION_URL`, local only): the rows the API never writes itself
   * (a match without the likes, a group without the create flow, a role), as the suites'
   * fixtures write them. Not the admin pool, whose writes are audited actions (rule 37).
   */
  owner: postgres.Sql;
  ownerUrl: string;
  redis: RedisClient;
  close: () => Promise<void>;
}

/**
 * The shared opening: `APP_ENV=local`, every URL on this machine (the member, admin and owner
 * databases and Redis), then the database's own report, in that order and before anything is
 * written. The connections, or the refusal to print (exit code 1).
 */
export const openLocal = async (
  source: Record<string, string | undefined>,
  applicationName: string,
  reportedEnv: (database: Database) => Promise<string>,
): Promise<LocalConnections | { refusal: string }> => {
  const envRefusal = appEnvRefusal(source.APP_ENV);
  if (envRefusal) return { refusal: envRefusal };
  let env: ReturnType<typeof loadEnv>;
  try {
    env = loadEnv(source);
  } catch (error) {
    return { refusal: (error as Error).message };
  }
  const remote = nonLocalUrls({
    DATABASE_URL: env.DATABASE_URL,
    ADMIN_DATABASE_URL: env.ADMIN_DATABASE_URL,
    DATABASE_MIGRATION_URL: source.DATABASE_MIGRATION_URL,
    REDIS_URL: env.REDIS_URL,
  });
  if (remote) return { refusal: `refused: ${remote}` };
  const member = createDatabase({
    url: env.DATABASE_URL,
    surface: 'member',
    appEnv: env.APP_ENV,
    max: 1,
    applicationName,
  });
  const reported = reportedEnvRefusal(await reportedEnv(member).catch(() => ''));
  if (reported) {
    await member.close();
    return { refusal: reported };
  }
  const owner = postgres(source.DATABASE_MIGRATION_URL!, { max: 1, onnotice: () => {} });
  const redis = new RedisClient(env.REDIS_URL);
  return {
    member,
    owner,
    ownerUrl: source.DATABASE_MIGRATION_URL!,
    redis,
    close: async () => {
      redis.close();
      await Promise.all([member.close(), owner.end()]);
    },
  };
};

/** The member's id by address, or null. */
export const memberIdOf = async (database: Database, email: string) => {
  const [row] = await database.db.execute<{ id: string | null }>(
    sql`SELECT member_id_by_email(${email})::text AS id`,
  );
  return row?.id ?? null;
};

/** The open 1:1 conversation between two members, or null. */
export const liveConversation = async (owner: postgres.Sql, a: string, b: string) => {
  const [low, high] = a < b ? [a, b] : [b, a];
  const [row] = await owner<{ id: string }[]>`
    SELECT id::text AS id FROM conversations
     WHERE user_a = ${low} AND user_b = ${high} AND state = 'open'
     ORDER BY created_at DESC LIMIT 1`;
  return row?.id ?? null;
};

/**
 * The API's chat send (MOD-08-API-06), wired as `main.ts` wires it, with its frames published
 * straight to the members' Redis channels (the gateway's `publishToUser` does the same). Text
 * only: media would need the signer.
 */
export const createLocalSender = async (local: LocalConnections) => {
  // Errors only: the logger writes every other level to stdout, which carries the tools' one
  // line (the session link, a message id) and nothing else.
  const logger = createLogger('error', { service: 'dev-tools', env: 'local' });
  const policies = createPolicyStore(postgresPolicySource(local.member), logger);
  await policies.reload();
  const rateLimits = { policies, limiter: createRedisRateLimiter(local.redis) };
  return createMessageSender({
    store: postgresSendStore(local.member),
    reader: postgresChatReader(local.member),
    signer: nullChatSigner,
    entitlements: createEntitlementResolver({
      source: postgresEntitlementSource(local.member),
      cache: redisEntitlementCache(local.redis),
    }),
    abuse: postgresAbuseRuleEvaluator({
      database: local.member,
      logger,
      limiter: rateLimits.limiter,
    }),
    limit: (policy, memberId) => checkRateLimit(rateLimits, policy, memberId, logger),
    publish: async (userId, frame) => {
      await local.redis.publish(
        userChannel(userId),
        JSON.stringify(ServerFrameSchema.parse(frame)),
      );
    },
    logger,
  });
};
