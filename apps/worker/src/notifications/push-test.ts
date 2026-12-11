import { EXPO_PUSH_TOKEN_PATTERN } from '@1minitman/contracts';
import { createExpoPushSender, SenderError, type PushSender } from '@1minitman/messaging';

// The owner's test push (MOD-11-API-02; GAP-MOD11-10): one push to one Expo token, from a
// machine the owner trusts, once a development build has a token. It reads and writes no
// database: it proves the sender and the vendor, not delivery (WRK-02). The words are an
// operator's check, not member-facing copy.

export const TEST_PUSH = { title: '1minitman test push', body: 'Push delivery works.' } as const;

export type TestPushResult = { ok: true; ticketId: string } | { ok: false; reason: string };

/** Sends the test push; every failure is a reason line that never quotes the token. */
export const sendTestPush = async (sender: PushSender, token: string): Promise<TestPushResult> => {
  if (!EXPO_PUSH_TOKEN_PATTERN.test(token)) {
    return {
      ok: false,
      reason: 'not an Expo push token (ExponentPushToken[…] or ExpoPushToken[…])',
    };
  }
  try {
    const [ticket] = await sender.send([{ to: token, ...TEST_PUSH, priority: 'high' }]);
    if (ticket?.status === 'ok') return { ok: true, ticketId: ticket.id };
    return { ok: false, reason: `refused by the vendor: ${ticket?.error ?? 'no ticket'}` };
  } catch (error) {
    if (error instanceof SenderError) return { ok: false, reason: error.message };
    throw error;
  }
};

/** `push:test <token>`: the arguments and settings the command reads. */
export const runPushTestCommand = async (
  args: readonly string[],
  env: Record<string, string | undefined>,
  sender: PushSender = createExpoPushSender(
    env.EXPO_PUSH_ACCESS_TOKEN ? { accessToken: env.EXPO_PUSH_ACCESS_TOKEN } : {},
  ),
): Promise<{ code: 0 | 1; line: string }> => {
  if (args.length !== 1) {
    return {
      code: 1,
      line: 'usage: pnpm --filter @1minitman/worker push:test <ExponentPushToken[…]>',
    };
  }
  const result = await sendTestPush(sender, args[0]!);
  return result.ok
    ? { code: 0, line: `sent: ticket ${result.ticketId}` }
    : { code: 1, line: `not sent: ${result.reason}` };
};
