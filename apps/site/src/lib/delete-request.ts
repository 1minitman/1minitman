// P-1478 (TRX-1253; GAP-MOD16-72): the website's delete-account page asks for the deletion through
// the contact form (`POST /public/v1/contact`, `kind: 'data_request'`, `topic: 'erase_account'`),
// which opens an erasure request for the DPO (P-0764). It runs the public form pipeline: a token
// first (`GET /public/v1/forms/contact/token`), sent no sooner than its `not_before`, and an
// `Idempotency-Key`. No CAPTCHA (MOD-14 plan rule 13). Pure: the network, the clock and the key
// are passed in, so the node tests drive every answer.

/** The form's key in the pipeline, and the `data-form` the W06 maintenance pause reads. */
export const DELETION_FORM = 'contact';
export const DELETION_KIND = 'data_request';
export const DELETION_TOPIC = 'erase_account';
/** Where the request came from, for the DPO. */
export const DELETION_SOURCE_PAGE = '/delete-account';
/** The longest the page waits for a token's `not_before` before sending. */
export const MAX_TOKEN_WAIT_MS = 30_000;

/** What the person sees after a send; `sent` is the same whatever the API did with it. */
export type DeletionOutcome = 'sent' | 'check' | 'busy' | 'paused' | 'failed';

export interface DeletionFields {
  name: string;
  email: string;
  note: string;
  honeypot: string;
}

export interface DeletionDeps {
  fetch: typeof fetch;
  apiUrl: string;
  locale: string;
  /** Sent as the message when the note is empty: the message may not be blank. */
  defaultMessage: string;
  newKey: () => string;
  now: () => number;
  wait: (ms: number) => Promise<void>;
}

/** The contact body for a deletion request. */
export function deletionBody(
  fields: DeletionFields,
  locale: string,
  token: string,
  fallback: string,
) {
  const note = fields.note.trim();
  return {
    form_token: token,
    honeypot: fields.honeypot,
    kind: DELETION_KIND,
    topic: DELETION_TOPIC,
    name: fields.name.trim(),
    email: fields.email.trim(),
    message: note === '' ? fallback : note,
    locale,
    source_page: DELETION_SOURCE_PAGE,
  };
}

/** The outcome of an answer, from its status and the problem's `reason`. */
export function outcomeOf(status: number, reason: string | undefined): DeletionOutcome {
  if (status >= 200 && status < 300) return 'sent';
  if (reason === 'validation') return 'check';
  if (reason === 'rate_limited') return 'busy';
  if (reason === 'maintenance') return 'paused';
  return 'failed';
}

/** A token's answer, or undefined when it is not one. */
function readToken(body: unknown): { token: string; notBefore: number } | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { token, not_before: notBefore } = body as Record<string, unknown>;
  if (typeof token !== 'string' || token === '') return undefined;
  const at = typeof notBefore === 'string' ? Date.parse(notBefore) : Number.NaN;
  return { token, notBefore: Number.isNaN(at) ? 0 : at };
}

async function reasonOf(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { reason?: unknown };
    return typeof body.reason === 'string' ? body.reason : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Asks for a token, waits for its `not_before`, and sends the request. A token that expired or
 * was sent too soon (410 `expired`, 409 `cooldown`) is replaced once. Never throws.
 */
export async function sendDeletionRequest(
  fields: DeletionFields,
  deps: DeletionDeps,
): Promise<DeletionOutcome> {
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const tokenResponse = await deps.fetch(
        new URL(`/public/v1/forms/${DELETION_FORM}/token`, deps.apiUrl),
        { headers: { Accept: 'application/json' } },
      );
      if (!tokenResponse.ok) return outcomeOf(tokenResponse.status, await reasonOf(tokenResponse));
      const token = readToken(await tokenResponse.json());
      if (!token) return 'failed';
      const early = token.notBefore - deps.now();
      if (early > 0) await deps.wait(Math.min(early, MAX_TOKEN_WAIT_MS));
      const response = await deps.fetch(new URL('/public/v1/contact', deps.apiUrl), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Idempotency-Key': deps.newKey(),
        },
        body: JSON.stringify(deletionBody(fields, deps.locale, token.token, deps.defaultMessage)),
      });
      if (response.ok) return 'sent';
      const reason = await reasonOf(response);
      if ((reason === 'expired' || reason === 'cooldown') && attempt === 0) continue;
      return outcomeOf(response.status, reason);
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}
