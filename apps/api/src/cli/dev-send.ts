import { assertAppEnv, type Database } from '@1minitman/db';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { DEFAULT_MEMBER, DEFAULT_PARTNER } from './dev-fixtures';
import { isExampleTestAddress } from './local-only';
import {
  consoleIo,
  createLocalSender,
  liveConversation,
  memberIdOf,
  openLocal,
  type Io,
} from './local-tools';

// A developer tool, local only (P-0928, TRX-703): one text message from one seeded member to
// another over their open conversation, through the API's own send (`createMessageSender`:
// entitlements, abuse rules, rate limits, `send_message()`, then `message.new` on both members'
// Redis channels). A running local API delivers it to the app's socket, so a Maestro flow can see
// a message arrive.
//
//   bun --env-file=<local env> src/cli/dev-send.ts [--from b@example.test] [--to a@example.test] --body "…"
//
// The same guards as `dev-fixtures`. It prints the new message's id on stdout.

const USAGE =
  'usage: dev-send [--from <address>@example.test] [--to <address>@example.test] --body <text>';

/** The whole command; returns the exit code (0 sent, 1 refused, 2 wrong arguments). */
export const runDevSend = async (
  argv: string[],
  source: Record<string, string | undefined> = process.env,
  io: Io = consoleIo,
  reportedEnv: (database: Database) => Promise<string> = assertAppEnv,
): Promise<number> => {
  let values: { from?: string; to?: string; body?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        from: { type: 'string', default: DEFAULT_PARTNER },
        to: { type: 'string', default: DEFAULT_MEMBER },
        body: { type: 'string' },
      },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const from = values.from?.trim() ?? '';
  const to = values.to?.trim() ?? '';
  for (const address of [from, to]) {
    if (!isExampleTestAddress(address)) {
      io.err(`refused: ${address || 'no address'} is not an @example.test address\n${USAGE}`);
      return 2;
    }
  }
  const body = values.body?.trim() ?? '';
  if (body === '') {
    io.err(`refused: --body is empty\n${USAGE}`);
    return 2;
  }

  const local = await openLocal(source, 'dev-send', reportedEnv);
  if ('refusal' in local) {
    io.err(local.refusal);
    return 1;
  }
  try {
    const sender = await memberIdOf(local.member, from);
    const recipient = await memberIdOf(local.member, to);
    if (!sender || !recipient) {
      io.err(`refused: ${!sender ? from : to} is not a member here; run dev-fixtures first`);
      return 1;
    }
    const conversationId = await liveConversation(local.owner, sender, recipient);
    if (!conversationId) {
      io.err(`refused: ${from} and ${to} have no open conversation; run dev-fixtures first`);
      return 1;
    }
    const send = await createLocalSender(local);
    const { message } = await send.send(
      sender,
      conversationId,
      { client_msg_id: randomUUID(), kind: 'text', body },
      'en',
    );
    io.out(message.id);
    io.err(`sent ${message.id} from ${from} to ${to} in ${conversationId}`);
    return 0;
  } finally {
    await local.close();
  }
};

if (import.meta.main) process.exit(await runDevSend(Bun.argv.slice(2)));
