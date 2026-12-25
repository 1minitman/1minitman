import { SenderError } from './ports';

/**
 * Coded default for a vendor call when a sender is given no `timeoutMs`;
 * `vendors.default.timeout_ms` is seeded at the same value (P-1005, TRX-781; migration 0293).
 */
export const DEFAULT_SEND_TIMEOUT_MS = 10_000;

/** A sender's call timeout in milliseconds, or a reader of its key asked on every call (P-1005). */
export type SendTimeout = number | (() => Promise<number>);

/** The timeout of one call: the option's value, else `DEFAULT_SEND_TIMEOUT_MS`. */
export const sendTimeoutOf = async (option: SendTimeout | undefined): Promise<number> =>
  typeof option === 'function' ? option() : (option ?? DEFAULT_SEND_TIMEOUT_MS);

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

/** A vendor's own numeric error code from a refused call's JSON body, when it gives one. */
const vendorCodeOf = (text: string): number | undefined => {
  try {
    const code = (JSON.parse(text) as { code?: unknown } | null)?.code;
    return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
  } catch {
    return undefined;
  }
};

interface Encoded {
  contentType: string;
  payload: string;
  /** Read the vendor's numeric error code from a refused call (Twilio, GAP-MOD11-18). */
  vendorCodes?: boolean;
}

/**
 * One POST to a vendor, bounded by a timeout (1MM-STD-16 section 6), with every failure turned
 * into a `SenderError`. The answer is read inside the timeout; a non-JSON answer to a successful
 * call is `unavailable`, since nothing proves the vendor accepted the message.
 */
const post = async (call: VendorCall, encoded: Encoded): Promise<unknown> => {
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
      headers: { 'content-type': encoded.contentType, ...call.headers },
      body: encoded.payload,
      signal,
    });
    text = await res.text();
  } catch {
    // Designed outcome: a timeout, an abort or a connection error. The cause is dropped: a
    // fetch error can carry the URL and, through it, nothing we want in a log.
    throw new SenderError(call.provider, 'unavailable');
  }
  // Only the number: the vendor's error text can quote the recipient or the body.
  const vendorCode = encoded.vendorCodes && !res.ok ? vendorCodeOf(text) : undefined;
  const code = vendorCode === undefined ? {} : { vendorCode };
  if (res.status === 429) {
    throw new SenderError(call.provider, 'rate_limited', {
      status: 429,
      retryAfterSeconds: retryAfter(res),
      ...code,
    });
  }
  if (res.status >= 500)
    throw new SenderError(call.provider, 'unavailable', { status: res.status, ...code });
  if (!res.ok) throw new SenderError(call.provider, 'rejected', { status: res.status, ...code });
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SenderError(call.provider, 'unavailable', { status: res.status });
  }
};

/** One JSON POST to a vendor (Resend, Termii). */
export const postJson = (call: VendorCall): Promise<unknown> =>
  post(call, { contentType: 'application/json', payload: JSON.stringify(call.body) });

/**
 * One form POST to a vendor (Twilio's REST API takes `application/x-www-form-urlencoded`). A
 * refused call's numeric vendor code is kept on the error; its text never is.
 */
export const postForm = (call: VendorCall & { body: Record<string, string> }): Promise<unknown> =>
  post(call, {
    contentType: 'application/x-www-form-urlencoded',
    payload: new URLSearchParams(call.body).toString(),
    vendorCodes: true,
  });

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A base URL without its trailing slashes. A loop, not a pattern: no backtracking on the input. */
export const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
};
