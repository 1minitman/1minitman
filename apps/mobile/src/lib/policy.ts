/**
 * Client-side numbers no source fixes, kept in one place so they change without touching a
 * screen. Each is a **Recommendation** (1MM-STD-13 section 3 for the retry values). They cannot
 * come from `GET /v1/config`, because they govern the requests that fetch it.
 */
export const REQUEST_POLICY = {
  /** The client's own request timeout; when it fires the error is `timeout`. */
  timeoutMs: 15_000,
  /** `backoff` class: at most 3 tries in all, for reads only. */
  maxTries: 3,
  /** Exponential backoff with jitter: about 1 s, 2 s, capped. */
  baseDelayMs: 1_000,
  maxDelayMs: 8_000,
} as const;
