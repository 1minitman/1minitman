import { assertAppEnv, type Database } from '@1minitman/db';
import { parseArgs } from 'node:util';
import { isExampleTestAddress } from './local-only';
import { consoleIo, openLocal, type Io, type LocalConnections } from './local-tools';

// A developer tool, local only (P-0973, TRX-748): what the journey flows left in the local
// database, so `apps/mobile/.maestro/run-journeys.sh` can check what a screen cannot show (which
// photo is main once it is reordered, that a report and a block were written). It reads only.
//
//   bun --env-file=<local env> src/cli/dev-journey-check.ts --member <address>@example.test
//
// The guards are `dev-fixtures`'s (`local-tools.ts`): APP_ENV=local, local URLs, a database that
// reports a local app_env(), an @example.test address. It prints one JSON line on stdout: the
// first live city's id, the member's status and bio, the main photo's media id, the member's
// live reactions by kind, and the reports and blocks the member made. Nothing in it is a secret
// or a person's data.
//
// P-1229 (TRX-1003): with `--text-prefix <run marker>` it also gives `sentTexts`, the bodies of
// every message the member wrote that starts with the marker (deleted ones too), in the order the
// server wrote them, so the outbox replay flow can check "in order, once" where a screen cannot.

const USAGE =
  'usage: dev-journey-check --member <address>@example.test [--text-prefix <run marker, 8+ characters>]';

/** A marker shorter than this could match a member's ordinary messages. */
const MIN_TEXT_PREFIX = 8;

export interface JourneyState {
  /** The first live market city (Lagos at launch): the sign-up flow picks it by search. */
  liveCityId: number | null;
  status: string | null;
  bio: string | null;
  mainMediaId: string | null;
  reactions: Record<string, number>;
  reports: number;
  blocks: number;
  /** P-1229: the member's message bodies that start with `--text-prefix`, oldest first. */
  sentTexts: string[];
}

/** The member's state as the journeys change it; `status` null: no such member. */
export const readJourneyState = async (
  local: LocalConnections,
  email: string,
  textPrefix?: string,
): Promise<JourneyState> => {
  const [city] = await local.owner<{ id: number }[]>`
    SELECT id FROM cities WHERE market_status = 'live' ORDER BY id LIMIT 1`;
  const liveCityId = city?.id ?? null;
  const [user] = await local.owner<{ id: string; status: string; bio: string | null }[]>`
    SELECT u.id::text AS id, u.status::text AS status, p.bio
      FROM users u LEFT JOIN profiles p ON p.user_id = u.id
     WHERE u.id = member_id_by_email(${email}) AND u.deleted_at IS NULL`;
  if (!user) {
    return {
      liveCityId,
      status: null,
      bio: null,
      mainMediaId: null,
      reactions: {},
      reports: 0,
      blocks: 0,
      sentTexts: [],
    };
  }
  const [main] = await local.owner<{ media_id: string }[]>`
    SELECT media_id::text AS media_id FROM profile_media
     WHERE user_id = ${user.id} AND is_main LIMIT 1`;
  const reactions = await local.owner<{ kind: string; n: number }[]>`
    SELECT kind::text AS kind, count(*)::int AS n FROM reactions
     WHERE actor_id = ${user.id} AND undone_at IS NULL GROUP BY kind`;
  const [counts] = await local.owner<{ reports: number; blocks: number }[]>`
    SELECT (SELECT count(*)::int FROM reports WHERE reporter_id = ${user.id}) AS reports,
           (SELECT count(*)::int FROM blocks WHERE blocker_id = ${user.id}) AS blocks`;
  // Every row, deleted or not, so a second copy cannot hide; the body is the run's own text.
  const sent = textPrefix
    ? await local.owner<{ body: string }[]>`
        SELECT body FROM messages
         WHERE sender_id = ${user.id} AND starts_with(body, ${textPrefix})
         ORDER BY created_at, id`
    : [];
  const byKind: Record<string, number> = {};
  for (const row of reactions) byKind[row.kind] = row.n;
  return {
    liveCityId,
    status: user.status,
    bio: user.bio,
    mainMediaId: main?.media_id ?? null,
    reactions: byKind,
    reports: counts?.reports ?? 0,
    blocks: counts?.blocks ?? 0,
    sentTexts: sent.map((row) => row.body),
  };
};

/** The whole command; returns the exit code (0 done, 1 refused, 2 wrong arguments). */
export const runDevJourneyCheck = async (
  argv: string[],
  source: Record<string, string | undefined> = process.env,
  io: Io = consoleIo,
  reportedEnv: (database: Database) => Promise<string> = assertAppEnv,
): Promise<number> => {
  let values: { member?: string; 'text-prefix'?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { member: { type: 'string' }, 'text-prefix': { type: 'string' } },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const member = values.member?.trim() ?? '';
  if (!isExampleTestAddress(member)) {
    io.err(`refused: ${member || 'no --member'} is not an @example.test address\n${USAGE}`);
    return 2;
  }
  const textPrefix = values['text-prefix'];
  if (textPrefix !== undefined && textPrefix.length < MIN_TEXT_PREFIX) {
    io.err(`refused: --text-prefix needs ${MIN_TEXT_PREFIX} or more characters\n${USAGE}`);
    return 2;
  }
  const local = await openLocal(source, 'dev-journey-check', reportedEnv);
  if ('refusal' in local) {
    io.err(local.refusal);
    return 1;
  }
  try {
    io.out(JSON.stringify(await readJourneyState(local, member, textPrefix)));
    return 0;
  } finally {
    await local.close();
  }
};

if (import.meta.main) process.exit(await runDevJourneyCheck(Bun.argv.slice(2)));
