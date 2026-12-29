// P-1156: a batched read (SMISMEMBER, MGET) that the Redis server refuses as a command it does not
// know or does not allow falls back to the single-key command, so a hosted Redis without the
// command keeps the behaviour rather than losing it. Only a server's refusal of the command
// counts: a timeout, a dropped connection or a wrong type is a failure like any other.

const UNKNOWN_COMMAND =
  /\bunknown command\b|\bcommand (?:is )?not (?:available|supported|allowed)\b|\bunsupported command\b/i;

export const isUnknownCommand = (error: unknown): boolean =>
  error instanceof Error && UNKNOWN_COMMAND.test(error.message);

/** Called once per adapter when the server refuses the batched command; the adapter then stays on the fallback. */
export type OnUnsupportedCommand = (command: string, error: unknown) => void;
