// MOD-10-WEB-01a (P-0903; TRX-678): B9 on the web, the Black Badge payment. Pure rules, no React.
//
// The member pays on Flutterwave's hosted checkout (DEC-025) and comes back to `/billing/return`
// (the API's redirect, web-checkout.ts); this app then polls `GET /v1/billing/flutterwave/verify`
// with its own `tx_ref`, never trusting the query's `status`. A payment can stay `pending` for
// about a minute while Flutterwave confirms it (GAP-MOD10-26).

/** `GET /v1/config` flag (seeded on): off, the app shows only "web billing is not open yet". */
export const WEB_PAYMENTS_FLAG = 'payments.flutterwave_web';

/** Where Flutterwave sends the member back (the API's `redirect_url`). */
export const RETURN_PATH = '/billing/return';

/** How often and how long the return page asks; after that it offers "Check again". */
export const POLL_EVERY_MS = 2000;
export const POLL_FOR_MS = 60_000;

/** The parts of `GET /v1/badge` this page reads. */
export interface BadgeOverview {
  application: { status: string; current_step: string } | null;
}

/**
 * What the Black Badge card shows (coordinator, 23 Dec 2026): Pay only when a payment is due, a
 * status line otherwise. A payment is due on an open draft whose next step is `pay` (every step
 * before it done). A member who paid but has not submitted yet also looks due; the checkout's
 * 409 `already_paid` covers that.
 */
export type BadgeState = 'due' | 'steps' | 'review' | 'fix' | 'verified' | 'closed';

export const badgeStateOf = (overview: BadgeOverview | undefined): BadgeState => {
  const application = overview?.application ?? null;
  if (!application) return 'steps';
  switch (application.status) {
    case 'draft':
      return application.current_step === 'pay' ? 'due' : 'steps';
    case 'submitted':
    case 'in_review':
      return 'review';
    case 'needs_fix':
      return 'fix';
    case 'approved':
      return 'verified';
    default:
      // not_approved, withdrawn: a new application starts in the app.
      return 'closed';
  }
};

/** The `tx_ref` Flutterwave sends back, if it is one of ours to ask about (4–80 characters). */
export const returnReference = (search: string): string | null => {
  const value = new URLSearchParams(search).get('tx_ref')?.trim() ?? '';
  return value.length >= 4 && value.length <= 80 ? value : null;
};

/** One pay attempt's Idempotency-Key, kept for the tab so a double click or reload reuses it. */
export interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
/** What a hosted checkout pays for: the Black Badge (P-0903) or a plan (P-0905). */
export type Purchase = 'badge' | 'premium' | 'gold';

// The badge keeps its first key name, so a tab mid-payment across a deploy keeps its key.
const KEYS: Record<Purchase, string> = {
  badge: '1minitman.billing.badgeCheckoutKey',
  premium: '1minitman.billing.premiumCheckoutKey',
  gold: '1minitman.billing.goldCheckoutKey',
};
/** What the tab is paying for: the return page (verify answers only a status) names it. */
const PAYING = '1minitman.billing.paying';

/** One key per purchase attempt, kept for the tab; asking marks the purchase as the one paid. */
export const attemptKey = (
  store: KeyStore | undefined,
  make: () => string,
  purchase: Purchase = 'badge',
): string => {
  store?.setItem(PAYING, purchase);
  const held = store?.getItem(KEYS[purchase]);
  if (held) return held;
  const fresh = make();
  store?.setItem(KEYS[purchase], fresh);
  return fresh;
};

/** What the tab last started paying for; the badge when nothing says otherwise. */
export const paying = (store: KeyStore | undefined): Purchase => {
  const value = store?.getItem(PAYING);
  return value === 'premium' || value === 'gold' ? value : 'badge';
};

/** A new attempt (after a decline or a payment): the next start asks for a new link. */
export const forgetAttempt = (store: KeyStore | undefined) => {
  store?.removeItem(KEYS[paying(store)]);
  store?.removeItem(PAYING);
};

/** Where the return page stands. */
export type ReturnState =
  | { kind: 'confirming'; since: number }
  | { kind: 'slow' }
  | { kind: 'paid' }
  | { kind: 'declined' }
  | { kind: 'notFound' }
  | { kind: 'error' };

/** The next state after one verify answer (`status` null: the request failed). */
export const nextReturnState = (
  state: ReturnState,
  answer: { httpStatus: number; status: 'pending' | 'succeeded' | 'failed' | null },
  now: number,
): ReturnState => {
  if (answer.httpStatus === 404) return { kind: 'notFound' };
  if (answer.status === 'succeeded') return { kind: 'paid' };
  if (answer.status === 'failed') return { kind: 'declined' };
  if (answer.status === null) return { kind: 'error' };
  if (state.kind === 'confirming' && now - state.since >= POLL_FOR_MS) return { kind: 'slow' };
  return state.kind === 'confirming' ? state : { kind: 'confirming', since: now };
};
