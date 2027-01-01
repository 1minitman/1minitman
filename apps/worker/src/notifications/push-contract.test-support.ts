import {
  ANDROID_PUSH_CHANNELS,
  PUSH_INTERRUPTION_LEVELS,
  PushDataSchema,
} from '@1minitman/contracts';
import type { PushMessage, PushSender } from '@1minitman/messaging';

// P-1400 (TRX-1175, GAP-STD18-01): every push a worker test sends is checked against the payload
// contract (1MM-STD-18 section 5): `data` to `PushDataSchema`, an interruption level Expo
// accepts, and only a channel the app creates (section 2.2).

const CHANNEL_IDS = new Set(ANDROID_PUSH_CHANNELS.map((channel) => channel.id));
const LEVELS = new Set<string>(PUSH_INTERRUPTION_LEVELS);

/** What is wrong with one message against the contract; empty when nothing is. */
export const pushContractProblems = (message: PushMessage): string[] => {
  const problems: string[] = [];
  const parsed = PushDataSchema.safeParse(message.data);
  if (!parsed.success) {
    problems.push(`data: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
  }
  if (message.interruptionLevel !== undefined && !LEVELS.has(message.interruptionLevel)) {
    problems.push(`interruptionLevel: ${message.interruptionLevel}`);
  }
  if (message.channelId !== undefined && !CHANNEL_IDS.has(message.channelId)) {
    problems.push(`channelId: ${message.channelId}`);
  }
  return problems;
};

/**
 * `sender`, with every message it is given checked first; a message that breaks the contract is
 * recorded in `problems` (the suite asserts it stays empty) and still passed on, so the test's
 * own expectations run as before.
 */
export const contractCheckedSender = (sender: PushSender, problems: string[]): PushSender => ({
  ...sender,
  send: (messages, options) => {
    for (const message of messages) {
      for (const problem of pushContractProblems(message)) problems.push(problem);
    }
    return sender.send(messages, options);
  },
});
