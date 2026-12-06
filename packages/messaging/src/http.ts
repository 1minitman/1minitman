import { SenderError } from './ports';

/** Coded default for a vendor call, used until the vendor's `remote_config` key is seeded (GAP-STD16-02). */
export const DEFAULT_SEND_TIMEOUT_MS = 10_000;

export interface VendorCall {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

const retryAfter = (res: Response): number | undefined => {
  const value = res.headers.get('retry-after');
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
};

/**
 * One JSON POST to a vendor, bounded by a timeout (1MM-STD-16 section 6), with every failure
 * turned into a `SenderError`. The answer is read inside the timeout; a non-JSON answer to a
 * successful call is `unavailable`, since nothing proves the vendor accepted the message.
 */
export const postJson = async (call: VendorCall): Promise<unknown> => {
  if (!Number.isInteger(call.timeoutMs) || call.timeoutMs <= 0) {
    throw new Error(`a call to ${call.provider} needs a positive timeout, got ${call.timeoutMs}`);
  }
  const timeout = AbortSignal.timeout(call.timeoutMs);
  const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
  let res: Response;
  let text: string;
  try {
    res = await (call.fetch ?? fetch)(call.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...call.headers },
      body: JSON.stringify(call.body),
      signal,
    });
    text = await res.text();
  } catch {
    // Designed outcome: a timeout, an abort or a connection error. The cause is dropped: a
    // fetch error can carry the URL and, through it, nothing we want in a log.
    throw new SenderError(call.provider, 'unavailable');
  }
  if (res.status === 429) {
    throw new SenderError(call.provider, 'rate_limited', {
      status: 429,
      retryAfterSeconds: retryAfter(res),
    });
  }
  if (res.status >= 500)
    throw new SenderError(call.provider, 'unavailable', { status: res.status });
  if (!res.ok) throw new SenderError(call.provider, 'rejected', { status: res.status });
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SenderError(call.provider, 'unavailable', { status: res.status });
  }
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A base URL without its trailing slashes. A loop, not a pattern: no backtracking on the input. */
export const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
};
