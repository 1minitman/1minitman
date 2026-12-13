// Rule 24 (MOD-08): a failed query's message carries its parameters ("Failed query: … params: …"),
// and the chat's parameters hold message bodies and search text. A store call that carries member
// text and fails unexpectedly is rethrown as an error naming only the driver code, so the error
// handler's log line (message and stack) never holds the text.

export class ChatStoreError extends Error {
  override readonly name = 'ChatStoreError';
}

/** The driver's code (a SQLSTATE or a connection code) through the cause chain, else the name. */
export const driverCode = (error: unknown): string => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z_]{2,32}$/.test(code)) return code;
  }
  return error instanceof Error ? error.name : 'unknown';
};

/** Runs a store call; an unexpected failure comes back as a `ChatStoreError` naming its code. */
export const scrubbed = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    throw new ChatStoreError(`${what} failed (${driverCode(error)})`);
  }
};
