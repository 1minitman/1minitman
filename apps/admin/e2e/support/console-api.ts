import type { Page, Route } from '@playwright/test';

/**
 * The console API, answered at the network boundary for browser tests. It keeps just enough
 * state to walk the A02 journeys: a session, the admin's factors and recovery codes. The
 * shapes are the merged `/admin/v1` operations; the app itself only ever calls the
 * generated client.
 */
export type SessionKind = 'none' | 'pending' | 'signed_in' | 'enrolment' | 'recovery';

export interface FakeFactor {
  id: string;
  kind: 'totp' | 'webauthn';
  label: string;
  confirmed_at: string | null;
  last_used_at: string | null;
}

export interface FakeState {
  session: SessionKind;
  email: string;
  displayName: string;
  passwordSet: boolean;
  passwordChangeRequired: boolean;
  factors: FakeFactor[];
  codesLeft: number;
  passkeysEnabled: boolean;
  /** False: step-up actions answer `reauth_required`, as an old sign-in does. */
  recentlyVerified: boolean;
  passwordMinLength: number | null;
  /** Every request seen, in order. */
  calls: { method: string; path: string; body: unknown; idempotencyKey: string | null }[];
}

export interface Answer {
  status: number;
  json?: unknown;
}
type Handler = (body: unknown, state: FakeState, path: string) => Answer | Promise<Answer>;

export const TOTP_ID = '11111111-1111-4111-8111-111111111111';
export const PASSKEY_ID = '22222222-2222-4222-8222-222222222222';
const NEW_FACTOR_ID = '33333333-3333-4333-8333-333333333333';
export const GOOD_CODE = '123456';
export const GOOD_PASSWORD = 'correct horse battery';
export const CODES = Array.from({ length: 10 }, (_, index) => `AAAAA-BBBB${index}`);
// A base64url challenge; the fake never checks the signature that comes back.
const CHALLENGE = 'dGVzdC1jaGFsbGVuZ2UtZm9yLXRoZS1mYWtlLWFwaQ';

export const problem = (status: number, reason: string, extra: object = {}): Answer => ({
  status,
  json: {
    type: `https://1minitman.test/problems/${reason}`,
    title: reason,
    status,
    instance: '/admin/v1',
    request_id: 'req_test_0001',
    reason,
    ...extra,
  },
});

export const totpFactor = (change: Partial<FakeFactor> = {}): FakeFactor => ({
  id: TOTP_ID,
  kind: 'totp',
  label: 'Work phone',
  confirmed_at: '2026-01-05T09:00:00.000Z',
  last_used_at: '2026-02-01T08:30:00.000Z',
  ...change,
});
export const passkeyFactor = (change: Partial<FakeFactor> = {}): FakeFactor => ({
  id: PASSKEY_ID,
  kind: 'webauthn',
  label: 'Laptop',
  confirmed_at: '2026-01-06T09:00:00.000Z',
  last_used_at: null,
  ...change,
});

const me = (state: FakeState) => {
  const confirmed = state.factors.filter((factor) => factor.confirmed_at !== null);
  return {
    admin: {
      id: '00000000-0000-4000-8000-000000000001',
      email: state.email,
      full_name: 'Ada Obi',
      display_name: state.displayName,
      status: state.session === 'enrolment' ? 'invited' : 'active',
      mfa_required: true,
      password_change_required: state.passwordChangeRequired,
    },
    roles: [
      {
        key: 'super_admin',
        scope: { kind: 'global', value: null },
        expires_at: null,
        is_break_glass: false,
      },
    ],
    permissions: [],
    environment: 'staging',
    settings: {
      password_min_length: state.passwordMinLength,
      session_idle_minutes: 30,
      session_idle_warning_minutes: 2,
      reauth_window_minutes: 10,
      recovery_codes_low_water: 3,
    },
    session: {
      id: '00000000-0000-4000-8000-000000000002',
      kind: state.session === 'none' || state.session === 'pending' ? 'signed_in' : state.session,
      idle_expires_at: '2026-03-01T10:30:00.000Z',
      expires_at: '2026-03-01T18:00:00.000Z',
      reauth_until: null,
    },
    enrolment: {
      password_set: state.passwordSet,
      confirmed_factors: confirmed.length,
      must_add_factor: state.session !== 'signed_in',
    },
    factors: state.factors,
    recovery_codes_left: state.codesLeft,
    passkeys_enabled: state.passkeysEnabled,
  };
};

const signedIn = (state: FakeState) =>
  state.session === 'signed_in' || state.session === 'enrolment' || state.session === 'recovery';
const text = (body: unknown, key: string) => {
  const value = (body as Record<string, unknown> | null)?.[key];
  return typeof value === 'string' ? value : '';
};
/** Step-up actions: free during setup, otherwise only after a recent check. */
const stepUp = (state: FakeState) =>
  state.session === 'signed_in' && !state.recentlyVerified
    ? problem(403, 'reauth_required', { permission: 'admin.self' })
    : undefined;

const finishFactor = (state: FakeState, factor: FakeFactor) => {
  state.factors = [...state.factors.filter((item) => item.id !== factor.id), factor];
  // Confirming a factor ends setup and counts as a fresh check.
  if (state.session !== 'signed_in') state.session = 'signed_in';
  state.recentlyVerified = true;
};

const DEFAULTS: Record<string, Handler> = {
  'GET /admin/v1/me': (_body, state) =>
    signedIn(state) ? { status: 200, json: me(state) } : problem(401, 'unauthenticated'),

  'POST /admin/v1/auth/password': (body, state) => {
    if (text(body, 'email') !== state.email || text(body, 'password') !== GOOD_PASSWORD) {
      return problem(401, 'invalid_credentials');
    }
    state.session = 'pending';
    const confirmed = state.factors.filter((factor) => factor.confirmed_at !== null);
    return {
      status: 200,
      json: {
        factors: confirmed.map(({ id, kind, label }) => ({ id, kind, label })),
        expires_at: '2026-03-01T10:05:00.000Z',
        passkeys_enabled: state.passkeysEnabled,
        recovery_codes_enabled: state.codesLeft > 0,
      },
    };
  },
  'POST /admin/v1/auth/mfa/totp': (body, state) => {
    if (state.session !== 'pending') return problem(401, 'unauthenticated');
    if (text(body, 'code') !== GOOD_CODE) return problem(401, 'code_wrong', { tries_left: 4 });
    state.session = 'signed_in';
    state.recentlyVerified = true;
    return { status: 204 };
  },
  'POST /admin/v1/auth/mfa/webauthn/options': (_body, state) =>
    state.session === 'pending'
      ? {
          status: 200,
          json: {
            challenge: CHALLENGE,
            rpId: 'localhost',
            userVerification: 'required',
            allowCredentials: [],
            timeout: 60_000,
          },
        }
      : problem(401, 'unauthenticated'),
  'POST /admin/v1/auth/mfa/webauthn/verify': (_body, state) => {
    if (state.session !== 'pending') return problem(401, 'unauthenticated');
    state.session = 'signed_in';
    state.recentlyVerified = true;
    return { status: 204 };
  },
  'POST /admin/v1/auth/recovery-code': (body, state) => {
    if (state.session !== 'pending') return problem(401, 'unauthenticated');
    if (!CODES.includes(text(body, 'code'))) return problem(401, 'code_wrong');
    state.session = 'recovery';
    state.codesLeft -= 1;
    return { status: 204 };
  },
  'POST /admin/v1/auth/sign-out': (_body, state) => {
    state.session = 'none';
    return { status: 204 };
  },
  'POST /admin/v1/invites/{token}/accept': (_body, state, path) => {
    if (!path.endsWith('/good-token/accept')) return problem(410, 'expired');
    state.session = 'enrolment';
    state.passwordSet = false;
    state.factors = [];
    state.codesLeft = 0;
    return { status: 204 };
  },
  'POST /admin/v1/me/password': (body, state) => {
    if (!signedIn(state)) return problem(401, 'unauthenticated');
    const refused = state.passwordSet ? stepUp(state) : undefined;
    if (refused) return refused;
    if (text(body, 'password') === 'breached passphrase 1') {
      return problem(422, 'validation', {
        errors: [{ path: 'password', code: 'breached', message: 'breached' }],
      });
    }
    state.passwordSet = true;
    state.passwordChangeRequired = false;
    return { status: 204 };
  },
  'POST /admin/v1/me/mfa/totp/start': (_body, state) =>
    stepUp(state) ?? {
      status: 200,
      json: {
        factor_id: NEW_FACTOR_ID,
        secret: 'JBSWY3DPEHPK3PXP',
        otpauth_uri:
          'otpauth://totp/1minitman%20admin:ada%40console.test?secret=JBSWY3DPEHPK3PXP&issuer=1minitman%20admin',
      },
    },
  'POST /admin/v1/me/mfa/totp/confirm': (body, state) => {
    if (text(body, 'code') !== GOOD_CODE) return problem(422, 'code_wrong');
    const factor = totpFactor({ id: NEW_FACTOR_ID, label: 'New phone', last_used_at: null });
    finishFactor(state, factor);
    return { status: 201, json: { id: factor.id, kind: factor.kind, label: factor.label } };
  },
  'POST /admin/v1/me/mfa/webauthn/register/options': (body, state) =>
    stepUp(state) ?? {
      status: 200,
      json: {
        challenge: CHALLENGE,
        rp: { name: '1minitman admin', id: 'localhost' },
        user: { id: 'YWRhLW9iaQ', name: state.email, displayName: text(body, 'label') },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: [],
        attestation: 'none',
        timeout: 60_000,
      },
    },
  'POST /admin/v1/me/mfa/webauthn/register/verify': (_body, state) => {
    const factor = passkeyFactor({ id: NEW_FACTOR_ID, label: 'New key' });
    finishFactor(state, factor);
    return { status: 201, json: { id: factor.id, kind: factor.kind, label: factor.label } };
  },
  'DELETE /admin/v1/me/mfa/{factor_id}': (_body, state, path) => {
    const refused = stepUp(state);
    if (refused) return refused;
    if (state.factors.length <= 1) return problem(409, 'last_method');
    state.factors = state.factors.filter((factor) => !path.endsWith(factor.id));
    return { status: 204 };
  },
  'POST /admin/v1/me/recovery-codes/regenerate': (_body, state) => {
    const refused = stepUp(state);
    if (refused) return refused;
    state.codesLeft = CODES.length;
    return { status: 200, json: { codes: CODES } };
  },
};

const PATTERNS: [RegExp, string][] = [
  [/^\/admin\/v1\/invites\/[^/]+\/accept$/, '/admin/v1/invites/{token}/accept'],
  [/^\/admin\/v1\/me\/mfa\/[0-9a-f-]{36}$/, '/admin/v1/me/mfa/{factor_id}'],
];

export interface FakeConsole {
  state: FakeState;
  /** Replaces the answer of one operation, for example `'POST /admin/v1/auth/password'`. */
  answer: (operation: string, handler: Handler) => void;
  /** The bodies sent to one operation. */
  sent: (operation: string) => unknown[];
  /** The `Idempotency-Key` of each request to one operation. */
  keys: (operation: string) => (string | null)[];
}

export const fakeConsoleApi = async (
  page: Page,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
): Promise<FakeConsole> => {
  const state: FakeState = {
    session: 'signed_in',
    email: 'ada@console.test',
    displayName: 'Ada',
    passwordSet: true,
    passwordChangeRequired: false,
    factors: [totpFactor(), passkeyFactor()],
    codesLeft: 8,
    passkeysEnabled: true,
    recentlyVerified: true,
    passwordMinLength: 12,
    calls: [],
    ...initial,
  };
  const overrides: Record<string, Handler> = {};
  const operationOf = (method: string, path: string) => {
    const template = PATTERNS.find(([pattern]) => pattern.test(path))?.[1] ?? path;
    return `${method} ${template}`;
  };

  await page.route('**/admin/v1/**', async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const operation = operationOf(request.method(), path);
    const body = ((): unknown => {
      try {
        return request.postDataJSON() as unknown;
      } catch {
        return null;
      }
    })();
    state.calls.push({
      method: request.method(),
      path,
      body,
      idempotencyKey: (await request.headerValue('idempotency-key')) ?? null,
    });
    const handler = overrides[operation] ?? DEFAULTS[operation];
    const answer = handler
      ? await handler(body, state, path)
      : problem(404, 'not_found', { detail: `No fake for ${operation}` });
    await route.fulfill({
      status: answer.status,
      ...(answer.json === undefined
        ? {}
        : {
            body: JSON.stringify(answer.json),
            contentType: answer.status >= 400 ? 'application/problem+json' : 'application/json',
          }),
    });
  });

  return {
    state,
    answer: (operation, handler) => {
      overrides[operation] = handler;
    },
    keys: (operation) =>
      state.calls
        .filter((call) => operationOf(call.method, call.path) === operation)
        .map((call) => call.idempotencyKey),
    sent: (operation) =>
      state.calls
        .filter((call) => operationOf(call.method, call.path) === operation)
        .map((call) => call.body),
  };
};

/** A virtual authenticator, so the browser's own passkey prompt answers without a person. */
export const addPasskeyDevice = async (page: Page) => {
  const session = await page.context().newCDPSession(page);
  await session.send('WebAuthn.enable');
  await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
};

/** Makes the browser's passkey prompt fail the way a dismissed prompt does. */
export const cancelPasskeyPrompts = (page: Page) =>
  page.addInitScript(() => {
    const cancelled = () => Promise.reject(new DOMException('Cancelled', 'NotAllowedError'));
    navigator.credentials.get = cancelled;
    navigator.credentials.create = cancelled;
  });
