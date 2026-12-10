/**
 * The web app's session (MOD-03-WEB-01a; TR §6.2, TRX-020, TRX-145).
 *
 * - The refresh token never reaches script: the API keeps it in the HttpOnly `__Host-mm_refresh`
 *   cookie, and the browser sends it with `credentials: 'include'`.
 * - The access token lives in this module's memory only. A reload loses it, and boot gets a new
 *   one from the cookie.
 * - A request answered 401 is refreshed once and sent once more. A refused refresh signs the tab
 *   out.
 *
 * Every tab shares one cookie, and the API rotates it on each refresh. Two tabs that refresh at
 * the same moment would present the same token, and a reused token ends the whole session family
 * (`token_reuse`). So refreshes are serialised across tabs:
 * - with `navigator.locks` where it exists;
 * - otherwise with a claim-and-wait over a BroadcastChannel (coordinator Q9, 10 Dec 2026);
 * - inside one tab, concurrent callers always share one refresh.
 */

export type FetchLike = (request: Request) => Promise<Response>;

/** What a refresh came to. `reason` is the problem code the API gave, or `network`. */
export type RefreshOutcome = { ok: true; accessToken: string } | { ok: false; reason: string };

/** The part of `navigator.locks` this module uses. */
export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

/** The part of `BroadcastChannel` this module uses. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export interface SessionOptions {
  /** Calls `POST /v1/auth/refresh`; the cookie travels with it. */
  refresh: () => Promise<RefreshOutcome>;
  locks?: LockManagerLike | undefined;
  channel?: ChannelLike | undefined;
  /** How long a claim waits to hear an earlier one (BroadcastChannel only). */
  claimWindowMs?: number;
  /** The longest wait for another tab's refresh before going ahead (BroadcastChannel only). */
  claimTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  randomId?: () => string;
}

/** The name of the cross-tab refresh lock. */
export const REFRESH_LOCK = '1minitman.refresh';

/** Requests that never carry the access token and are never refreshed and resent. */
const PRE_SESSION = /\/v1\/auth\/(refresh|password\/login|device\/start|device\/verify)$/;
/**
 * Auth requests answer 401 for their own reasons (a wrong code, an ended pending token), so they
 * are not refreshed and resent. Sign-out is the exception: it needs a live access token, and a
 * sign-out refused for an expired one would leave the refresh cookie alive, signing the member
 * back in on the next load. `logout` and `logout-others` are refreshed and resent like any
 * member request.
 */
const NO_RESEND = /\/v1\/auth\/(?!logout$|logout-others$)/;

type Message =
  { kind: 'claim'; id: string; at: number } | { kind: 'done'; id: string } | { kind: 'signed_out' };

const isMessage = (data: unknown): data is Message =>
  typeof data === 'object' &&
  data !== null &&
  ['claim', 'done', 'signed_out'].includes((data as { kind?: unknown }).kind as string);

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const createSession = (options: SessionOptions) => {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const randomId = options.randomId ?? (() => crypto.randomUUID());
  const claimWindowMs = options.claimWindowMs ?? 60;
  const claimTimeoutMs = options.claimTimeoutMs ?? 10_000;

  let accessToken: string | undefined;
  let inFlight: Promise<RefreshOutcome> | undefined;
  const signedOutListeners = new Set<(reason: string) => void>();

  // Claims other tabs have made and not yet finished: id -> when it was made.
  const openClaims = new Map<string, number>();
  const doneWaiters = new Set<() => void>();
  options.channel?.addEventListener('message', ({ data }) => {
    if (!isMessage(data)) return;
    if (data.kind === 'claim') openClaims.set(data.id, data.at);
    if (data.kind === 'done') {
      openClaims.delete(data.id);
      for (const wake of doneWaiters) wake();
    }
    if (data.kind === 'signed_out') signOutHere('signed_out');
  });

  const signOutHere = (reason: string) => {
    accessToken = undefined;
    for (const listener of signedOutListeners) listener(reason);
  };

  /** Resolves when another tab says it is done, or after `ms`. */
  const nextDone = (ms: number) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        doneWaiters.delete(wake);
        resolve();
      };
      doneWaiters.add(wake);
      void sleep(ms).then(wake);
    });

  /** Claim-and-wait: the earliest claim goes first; ties break on the id. */
  const withBroadcastClaim = async (
    channel: ChannelLike,
    work: () => Promise<RefreshOutcome>,
  ): Promise<RefreshOutcome> => {
    const id = randomId();
    const at = now();
    channel.postMessage({ kind: 'claim', id, at } satisfies Message);
    await sleep(claimWindowMs);
    const deadline = now() + claimTimeoutMs;
    const ahead = () =>
      [...openClaims].some(
        ([otherId, otherAt]) => otherAt < at || (otherAt === at && otherId < id),
      );
    while (ahead() && now() < deadline) await nextDone(deadline - now());
    try {
      return await work();
    } finally {
      channel.postMessage({ kind: 'done', id } satisfies Message);
    }
  };

  const refreshAcrossTabs = (): Promise<RefreshOutcome> => {
    const work = async (): Promise<RefreshOutcome> => {
      const outcome = await options
        .refresh()
        .catch((): RefreshOutcome => ({ ok: false, reason: 'network' }));
      if (outcome.ok) accessToken = outcome.accessToken;
      // A network failure leaves the session as it was: the cookie may still be good.
      else if (outcome.reason !== 'network') signOutHere(outcome.reason);
      return outcome;
    };
    if (options.locks) return options.locks.request(REFRESH_LOCK, work);
    if (options.channel) return withBroadcastClaim(options.channel, work);
    return work();
  };

  /** One refresh at a time in this tab; callers that arrive meanwhile share its outcome. */
  const refresh = (): Promise<RefreshOutcome> => {
    inFlight ??= refreshAcrossTabs().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const withBearer = (request: Request) => {
    if (!accessToken || PRE_SESSION.test(new URL(request.url).pathname)) return request;
    const headers = new Headers(request.headers);
    headers.set('Authorization', `Bearer ${accessToken}`);
    return new Request(request, { headers });
  };

  /** Wraps `base`: adds the access token, and on a 401 refreshes once and resends once. */
  const wrapFetch =
    (base: FetchLike): FetchLike =>
    async (request) => {
      const path = new URL(request.url).pathname;
      if (NO_RESEND.test(path)) return base(withBearer(request));
      const second = request.clone();
      const first = await base(withBearer(request));
      if (first.status !== 401) return first;
      const outcome = await refresh();
      if (!outcome.ok) return first;
      return base(withBearer(second));
    };

  return {
    /** True while this tab holds an access token. */
    hasAccessToken: () => accessToken !== undefined,
    /** Keeps the access token a sign-in answer carried. */
    signedIn: (token: string) => {
      accessToken = token;
    },
    /** Forgets the token here and tells the other tabs. */
    signOut: () => {
      options.channel?.postMessage({ kind: 'signed_out' } satisfies Message);
      signOutHere('signed_out');
    },
    refresh,
    wrapFetch,
    /** Called with the reason when this tab's session ends. Returns the unsubscribe. */
    onSignedOut: (listener: (reason: string) => void) => {
      signedOutListeners.add(listener);
      return () => {
        signedOutListeners.delete(listener);
      };
    },
  };
};

export type Session = ReturnType<typeof createSession>;
