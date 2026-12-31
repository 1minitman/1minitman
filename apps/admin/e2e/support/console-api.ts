import { expect, type Page, type Request, type Route } from '@playwright/test';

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

/** A role key `GET /me` lists as a break-glass grant. */
export const BREAK_GLASS_ROLE = 'break_glass';

/** The id `GET /me` gives a role key: stable, so a test can name the role a view is shared with. */
export const roleIdOf = (key: string) =>
  `0191a2b3-c4d5-7e6f-8a9b-${[...key]
    .reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 0xffffffffffff, 7)
    .toString(16)
    .padStart(12, '0')}`;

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
  /** The permission keys `GET /me` lists (all with `requires_reauth`). */
  permissions: string[];
  /** The role keys `GET /me` lists, all held globally. */
  roleKeys: string[];
  /** The session's idle expiry and absolute end, as times on the clock (ms). */
  idleExpiresAt: number;
  expiresAt: number;
  idleMinutes: number | null;
  idleWarningMinutes: number | null;
  /** P-1348: `settings.display_timezone` (null: the console keeps the browser's zone). */
  displayTimezone: string | null;
  /** How the next request of this session is refused, as the API does for an ended session. */
  ended: 'idle' | 'expired' | 'revoked' | null;
  /** The signed-in admin's sessions, and everyone's (A03). */
  ownSessions: FakeSession[];
  adminSessions: FakeAdminSession[];
  /** How far the page's clock was moved ahead of this process's (`forwardClock`), in ms. */
  clockAhead: number;
  /** Sent on the stream when a tab connects: `session.revoked` ends the tab's session. */
  streamEvents: string[];
  /** The environment `GET /me` reports (the shell's badge reads it). */
  environment: 'local' | 'dev' | 'demo' | 'staging' | 'production';
  /** The admin's own notices, newest first (MOD-00-ADM-03b). */
  notices: FakeNotice[];
  /** What `GET /search` finds: the items of each group whose title holds the term. */
  searchGroups: {
    type: string;
    items: { id: string; title: string; subtitle?: string; link: string }[];
  }[];
  /** Every request seen, in order. */
  calls: {
    method: string;
    path: string;
    /** The query string as sent, without `?`. */
    query: string;
    body: unknown;
    idempotencyKey: string | null;
    /** The `If-Match` the request carried (MOD-02-ADM-01a). */
    ifMatch: string | null;
  }[];
}

export interface FakeNotice {
  id: string;
  type: string;
  priority: 1 | 2 | 3;
  title: string;
  body: string | null;
  link: string | null;
  created_at: string;
  read_at: string | null;
}

export interface FakeSession {
  id: string;
  created_at: string;
  last_seen_at: string;
  idle_expires_at: string;
  expires_at: string;
  factor: { kind: 'totp' | 'webauthn'; label: string } | null;
  ip: string | null;
  ip_country: string | null;
  ip_city: string | null;
  user_agent: string | null;
  status: 'live' | 'idle' | 'expired' | 'revoked';
  revoke_reason: string | null;
  is_current?: boolean;
}

export const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
export const SESSION_ID = '00000000-0000-4000-8000-000000000002';
export const OTHER_ADMIN_ID = '00000000-0000-4000-8000-0000000000a1';
export const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const SAFARI_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
export const EDGE_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

/** A row of everyone's list: the session, and the admin it belongs to by id, name and masked e-mail. */
export type FakeAdminSession = FakeSession & {
  admin_id: string;
  admin_display_name: string;
  admin_email_masked: string;
};

export const fakeSession = (change: Partial<FakeSession> = {}): FakeSession => ({
  id: SESSION_ID,
  created_at: '2026-03-01T14:02:00.000Z',
  last_seen_at: '2026-03-01T21:12:00.000Z',
  idle_expires_at: '2026-03-01T21:42:00.000Z',
  expires_at: '2026-03-01T22:02:00.000Z',
  factor: { kind: 'webauthn', label: 'Laptop' },
  ip: '203.0.113.7',
  ip_country: 'NG',
  ip_city: 'Lagos',
  user_agent: CHROME_MAC,
  status: 'live',
  revoke_reason: null,
  ...change,
});

export interface Answer {
  status: number;
  json?: unknown;
  /** Extra response headers, such as a row's `ETag`. */
  headers?: Record<string, string>;
}
type Handler = (
  body: unknown,
  state: FakeState,
  path: string,
  query: URLSearchParams,
) => Answer | Promise<Answer>;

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

/** `GET /me`'s body for this state (a spec may change it, e.g. to give a permission scopes). */
export const me = (state: FakeState) => {
  const confirmed = state.factors.filter((factor) => factor.confirmed_at !== null);
  return {
    admin: {
      id: ADMIN_ID,
      email: state.email,
      full_name: 'Ada Obi',
      display_name: state.displayName,
      status: state.session === 'enrolment' ? 'invited' : 'active',
      mfa_required: true,
      password_change_required: state.passwordChangeRequired,
    },
    roles: state.roleKeys.map((key) => ({
      id: roleIdOf(key),
      key,
      name: key,
      scope: { kind: 'global', value: null },
      expires_at: null,
      is_break_glass: key === BREAK_GLASS_ROLE,
    })),
    permissions: state.permissions.map((key) => ({
      key,
      is_sensitive: true,
      requires_reason: true,
      requires_approval: false,
      requires_reauth: true,
      scopes: [{ kind: 'global', value: null }],
    })),
    environment: state.environment,
    settings: {
      password_min_length: state.passwordMinLength,
      session_idle_minutes: state.idleMinutes,
      session_idle_warning_minutes: state.idleWarningMinutes,
      reauth_window_minutes: 10,
      recovery_codes_low_water: 3,
      display_timezone: state.displayTimezone,
    },
    session: {
      id: SESSION_ID,
      kind: state.session === 'none' || state.session === 'pending' ? 'signed_in' : state.session,
      idle_expires_at: new Date(state.idleExpiresAt).toISOString(),
      expires_at: new Date(state.expiresAt).toISOString(),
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

/** The refusal of a session that is over, as every signed-in operation gives it. */
const over = (state: FakeState) =>
  state.ended ? problem(401, 'session_expired', { cause: state.ended }) : undefined;
/** A permission route: the key, then the fresh check (the pipeline's order). */
export const permitted = (state: FakeState, key: string) => {
  const gone = over(state);
  if (gone) return gone;
  if (!signedIn(state)) return problem(401, 'unauthenticated');
  if (!state.permissions.includes(key)) return problem(403, 'permission', { permission: key });
  return state.recentlyVerified ? undefined : problem(403, 'reauth_required', { permission: key });
};
const REASON_BOUNDS = { min: 5, max: 2000 };
const badReason = (body: unknown) => {
  const length = text(body, 'reason').trim().length;
  return length < REASON_BOUNDS.min || length > REASON_BOUNDS.max
    ? problem(422, 'validation', {
        errors: [{ path: 'reason', code: length < REASON_BOUNDS.min ? 'too_short' : 'too_long' }],
      })
    : undefined;
};

const emptyPage = { items: [], next_cursor: null, prev_cursor: null, has_more: false };

const DEFAULTS: Record<string, Handler> = {
  // The shell's own reads and writes (MOD-00-ADM-03b).
  'GET /admin/v1/notifications': (_body, state, _path, query) => {
    if (!signedIn(state)) return problem(401, 'unauthenticated');
    const limit = Number(query.get('limit') ?? 25);
    const offset = Number(query.get('cursor') || 0);
    const shown = state.notices.filter((n) => query.get('unread') !== 'true' || !n.read_at);
    const items = shown.slice(offset, offset + limit);
    const more = offset + limit < shown.length;
    return {
      status: 200,
      json: {
        items,
        next_cursor: more ? String(offset + limit) : null,
        prev_cursor: null,
        has_more: more,
        unread_count: state.notices.filter((n) => !n.read_at).length,
      },
    };
  },
  'POST /admin/v1/notifications/{notification_id}/read': (_body, state, path) => {
    const notice = state.notices.find((n) => path.endsWith(`/${n.id}/read`));
    if (!notice) return problem(404, 'not_found');
    notice.read_at ??= new Date().toISOString();
    return { status: 200, json: notice };
  },
  'POST /admin/v1/notifications/read-all': (_body, state) => {
    const unread = state.notices.filter((n) => !n.read_at);
    for (const n of unread) n.read_at = new Date().toISOString();
    return { status: 200, json: { marked: unread.length } };
  },
  // P-1282: the term in the body; the console never sends the deprecated GET.
  'POST /admin/v1/search': (body, state) => {
    const q = ((body as { q?: string } | null)?.q ?? '').trim().toLowerCase();
    const groups = state.searchGroups
      .map((group) => ({
        type: group.type,
        items: group.items.filter((item) => item.title.toLowerCase().includes(q)),
      }))
      .filter((group) => group.items.length > 0);
    return { status: 200, json: { groups } };
  },
  'GET /admin/v1/approvals': () => ({ status: 200, json: emptyPage }),
  'GET /admin/v1/approvals/count': () => ({ status: 200, json: { count: 0 } }),
  // A04 queue counts (P-0893): none by default; a spec answers its own.
  'GET /admin/v1/queues/counts': () => ({ status: 200, json: { items: [] } }),
  'GET /admin/v1/me': (_body, state) =>
    over(state) ??
    (signedIn(state) ? { status: 200, json: me(state) } : problem(401, 'unauthenticated')),

  'POST /admin/v1/auth/keep-alive': (_body, state) => {
    const refused = over(state);
    if (refused) return refused;
    if (!signedIn(state)) return problem(401, 'unauthenticated');
    // Rule 18: the idle expiry moves on, never past the absolute end.
    const now = Date.now() + state.clockAhead;
    state.idleExpiresAt = Math.min(now + (state.idleMinutes ?? 30) * 60_000, state.expiresAt);
    return {
      status: 200,
      json: {
        idle_expires_at: new Date(state.idleExpiresAt).toISOString(),
        expires_at: new Date(state.expiresAt).toISOString(),
      },
    };
  },
  'POST /admin/v1/auth/step-up/webauthn/options': (_body, state) =>
    signedIn(state)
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
  'POST /admin/v1/auth/step-up': (body, state) => {
    if (!signedIn(state)) return problem(401, 'unauthenticated');
    const passkey = (body as { webauthn?: unknown } | null)?.webauthn !== undefined;
    const known = state.factors.some((factor) => factor.id === text(body, 'factor_id'));
    if (!passkey && (!known || text(body, 'code') !== GOOD_CODE)) {
      return problem(422, 'code_wrong', { tries_left: 4 });
    }
    state.recentlyVerified = true;
    return { status: 200, json: { reauth_until: new Date(Date.now() + 600_000).toISOString() } };
  },
  'GET /admin/v1/me/sessions': (_body, state) =>
    signedIn(state)
      ? {
          status: 200,
          json: {
            items: state.ownSessions.map((item) => ({
              ...item,
              is_current: item.id === SESSION_ID,
            })),
          },
        }
      : problem(401, 'unauthenticated'),
  'DELETE /admin/v1/me/sessions/{session_id}': (_body, state, path) => {
    const found = state.ownSessions.find((item) => path.endsWith(item.id));
    if (!found) return problem(404, 'not_found');
    if (found.status !== 'live') return problem(409, 'illegal_state');
    found.status = 'revoked';
    found.revoke_reason = 'sign_out_others';
    return { status: 204 };
  },
  'GET /admin/v1/admin-sessions': (_body, state, path, query) => {
    const refused = permitted(state, 'admins.manage');
    if (refused) return refused;
    const live = query.get('live');
    const status = query.get('status');
    const admin = query.get('admin_id');
    const items = state.adminSessions.filter(
      (item) =>
        (live === null || (item.status === 'live') === (live === 'true')) &&
        (status === null || item.status === status) &&
        (admin === null || item.admin_id === admin),
    );
    return {
      status: 200,
      json: { items, next_cursor: null, prev_cursor: null, has_more: false },
    };
  },
  'DELETE /admin/v1/admin-sessions/{session_id}': (body, state, path) => {
    const refused = permitted(state, 'admins.sessions.revoke') ?? badReason(body);
    if (refused) return refused;
    const found = state.adminSessions.find((item) => path.endsWith(item.id));
    if (!found) return problem(404, 'not_found');
    if (found.status !== 'live') return problem(409, 'illegal_state');
    found.status = 'revoked';
    found.revoke_reason = 'admin';
    return { status: 204 };
  },
  'POST /admin/v1/me/sessions/revoke-others': (_body, state) => {
    if (!signedIn(state)) return problem(401, 'unauthenticated');
    const others = state.ownSessions.filter(
      (item) => item.status === 'live' && item.id !== SESSION_ID,
    );
    others.forEach((item) => {
      item.status = 'revoked';
      item.revoke_reason = 'sign_out_others';
    });
    for (const row of state.adminSessions) {
      if (others.some((item) => item.id === row.id)) {
        row.status = 'revoked';
        row.revoke_reason = 'sign_out_others';
      }
    }
    return { status: 200, json: { revoked: others.length } };
  },
  'POST /admin/v1/admin-sessions/revoke-all': (body, state) => {
    const refused = permitted(state, 'admins.sessions.revoke') ?? badReason(body);
    if (refused) return refused;
    const target = text(body, 'admin_id');
    const live = state.adminSessions.filter(
      (item) => item.admin_id === target && item.status === 'live' && item.id !== SESSION_ID,
    );
    live.forEach((item) => {
      item.status = 'revoked';
      item.revoke_reason = 'admin';
    });
    return { status: 200, json: { revoked: live.length } };
  },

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
  [/^\/admin\/v1\/saved-views\/[0-9a-f-]{36}$/, '/admin/v1/saved-views/{view_id}'],
  [/^\/admin\/v1\/feedback\/[0-9a-f-]{36}\/ticket$/, '/admin/v1/feedback/{id}/ticket'],
  [
    /^\/admin\/v1\/i18n\/[a-zA-Z0-9_.-]+\/(en|pcm|fr)\/review$/,
    '/admin/v1/i18n/{key}/{locale}/review',
  ],
  [
    /^\/admin\/v1\/i18n\/(?!publish$)[a-zA-Z0-9_.-]+\/(en|pcm|fr)$/,
    '/admin/v1/i18n/{key}/{locale}',
  ],
  [
    /^\/admin\/v1\/notifications\/[0-9a-f-]{36}\/read$/,
    '/admin/v1/notifications/{notification_id}/read',
  ],
  [/^\/admin\/v1\/catalogues\/prompts\/[a-z0-9_]+$/, '/admin/v1/catalogues/prompts/{id}'],
  [/^\/admin\/v1\/catalogues\/vibes\/[a-z0-9_]+$/, '/admin/v1/catalogues/vibes/{id}'],
  [/^\/admin\/v1\/catalogues\/effects\/[a-z0-9_]+$/, '/admin/v1/catalogues/effects/{id}'],
  [/^\/admin\/v1\/catalogues\/options\/[a-z0-9_]+$/, '/admin/v1/catalogues/options/{id}'],
  [/^\/admin\/v1\/catalogues\/industries\/[a-z0-9_]+$/, '/admin/v1/catalogues/industries/{id}'],
  [/^\/admin\/v1\/catalogues\/languages\/[A-Za-z0-9-]+$/, '/admin/v1/catalogues/languages/{id}'],
  [
    /^\/admin\/v1\/catalogues\/report-reasons\/[a-z0-9_]+$/,
    '/admin/v1/catalogues/report-reasons/{id}',
  ],
  [/^\/admin\/v1\/invites\/[^/]+\/accept$/, '/admin/v1/invites/{token}/accept'],
  [/^\/admin\/v1\/audit\/[^/]+\/\d+$/, '/admin/v1/audit/{created_at}/{id}'],
  [/^\/admin\/v1\/exports\/[0-9a-f-]{36}\/download-link$/, '/admin/v1/exports/{id}/download-link'],
  [/^\/admin\/v1\/me\/mfa\/[0-9a-f-]{36}$/, '/admin/v1/me/mfa/{factor_id}'],
  [/^\/admin\/v1\/me\/sessions\/[0-9a-f-]{36}$/, '/admin/v1/me/sessions/{session_id}'],
  [/^\/admin\/v1\/admin-sessions\/[0-9a-f-]{36}$/, '/admin/v1/admin-sessions/{session_id}'],
  [/^\/admin\/v1\/admins\/[0-9a-f-]{36}$/, '/admin/v1/admins/{admin_id}'],
  [
    /^\/admin\/v1\/admins\/[0-9a-f-]{36}\/resend-invite$/,
    '/admin/v1/admins/{admin_id}/resend-invite',
  ],
  [/^\/admin\/v1\/admins\/[0-9a-f-]{36}\/suspend$/, '/admin/v1/admins/{admin_id}/suspend'],
  [/^\/admin\/v1\/admins\/[0-9a-f-]{36}\/reactivate$/, '/admin/v1/admins/{admin_id}/reactivate'],
  [/^\/admin\/v1\/admins\/[0-9a-f-]{36}\/deactivate$/, '/admin/v1/admins/{admin_id}/deactivate'],
  [/^\/admin\/v1\/admins\/[0-9a-f-]{36}\/reset-mfa$/, '/admin/v1/admins/{admin_id}/reset-mfa'],
  [/^\/admin\/v1\/admins\/[0-9a-f-]{36}\/unlock$/, '/admin/v1/admins/{admin_id}/unlock'],
  [/^\/admin\/v1\/roles\/[0-9a-f-]{36}$/, '/admin/v1/roles/{role_id}'],
  [/^\/admin\/v1\/roles\/[0-9a-f-]{36}\/clone$/, '/admin/v1/roles/{role_id}/clone'],
  [/^\/admin\/v1\/roles\/[0-9a-f-]{36}\/retire$/, '/admin/v1/roles/{role_id}/retire'],
  [/^\/admin\/v1\/roles\/[0-9a-f-]{36}\/restore$/, '/admin/v1/roles/{role_id}/restore'],
  [/^\/admin\/v1\/roles\/[0-9a-f-]{36}\/permissions$/, '/admin/v1/roles/{role_id}/permissions'],
  [/^\/admin\/v1\/roles\/[0-9a-f-]{36}\/history$/, '/admin/v1/roles/{role_id}/history'],
  [/^\/admin\/v1\/grants\/[0-9a-f-]{36}\/revoke$/, '/admin/v1/grants/{grant_id}/revoke'],
  [/^\/admin\/v1\/grants\/[0-9a-f-]{36}\/extend$/, '/admin/v1/grants/{grant_id}/extend'],
  [
    /^\/admin\/v1\/config\/flags\/[a-z0-9_.]+\/overrides$/,
    '/admin/v1/config/flags/{key}/overrides',
  ],
  [/^\/admin\/v1\/config\/flags\/[a-z0-9_.]+$/, '/admin/v1/config/flags/{key}'],
  [/^\/admin\/v1\/config\/remote\/[a-z0-9_.]+$/, '/admin/v1/config/remote/{key}'],
  [
    /^\/admin\/v1\/config\/maintenance\/[0-9a-f-]{36}\/cancel$/,
    '/admin/v1/config/maintenance/{id}/cancel',
  ],
  [/^\/admin\/v1\/security\/rate-limits\/[a-z0-9_.]+$/, '/admin/v1/security/rate-limits/{key}'],
  [/^\/admin\/v1\/config\/markets\/cities\/[0-9]+$/, '/admin/v1/config/markets/cities/{id}'],
  [
    /^\/admin\/v1\/config\/vendors\/[a-z_]+\/rotate-secret$/,
    '/admin/v1/config/vendors/{vendor}/rotate-secret',
  ],
  [/^\/admin\/v1\/jobs\/runs\/[0-9a-f-]{36}\/retry$/, '/admin/v1/jobs/runs/{id}/retry'],
  [/^\/admin\/v1\/jobs\/[a-z_.]+\/run$/, '/admin/v1/jobs/{name}/run'],
  [/^\/admin\/v1\/approvals\/[0-9a-f-]{36}$/, '/admin/v1/approvals/{approval_id}'],
  [/^\/admin\/v1\/approvals\/[0-9a-f-]{36}\/approve$/, '/admin/v1/approvals/{approval_id}/approve'],
  [/^\/admin\/v1\/approvals\/[0-9a-f-]{36}\/reject$/, '/admin/v1/approvals/{approval_id}/reject'],
  [/^\/admin\/v1\/approvals\/[0-9a-f-]{36}\/cancel$/, '/admin/v1/approvals/{approval_id}/cancel'],
];

export interface FakeConsole {
  state: FakeState;
  /** Replaces the answer of one operation, for example `'POST /admin/v1/auth/password'`. */
  answer: (operation: string, handler: Handler) => void;
  /** The next request to one operation gets no answer: it is recorded, then the connection drops. */
  dropNext: (operation: string) => void;
  /** The bodies sent to one operation. */
  sent: (operation: string) => unknown[];
  /** The `Idempotency-Key` of each request to one operation. */
  keys: (operation: string) => (string | null)[];
  /**
   * Resolves once every `/admin/v1` request the page has sent is answered and read. Change
   * `state` after it, not before: a read already in flight was answered from the old state,
   * and the app may still act on that answer (a 401 sends it to sign-in).
   */
  settled: () => Promise<void>;
}

const states = new WeakMap<Page, FakeState>();
/**
 * Moves the page's clock on (`page.clock.install()` first) and tells the fake API, so the
 * times it answers with stay on the page's clock.
 */
export const forwardClock = async (page: Page, ms: number) => {
  const state = states.get(page);
  if (state) state.clockAhead += ms;
  await page.clock.fastForward(ms);
};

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
    permissions: [],
    // Far enough ahead that no test meets the idle clock unless it sets these itself.
    idleExpiresAt: Date.now() + 30 * 60_000,
    expiresAt: Date.now() + 8 * 3_600_000,
    idleMinutes: 30,
    idleWarningMinutes: 2,
    displayTimezone: null,
    ended: null,
    ownSessions: [fakeSession()],
    adminSessions: [],
    clockAhead: 0,
    streamEvents: [],
    environment: 'staging',
    notices: [],
    searchGroups: [],
    roleKeys: ['super_admin'],
    calls: [],
    ...initial,
  };
  states.set(page, state);
  const overrides: Record<string, Handler> = {};
  const drops: Record<string, number> = {};
  const operationOf = (method: string, path: string) => {
    const template = PATTERNS.find(([pattern]) => pattern.test(path))?.[1] ?? path;
    return `${method} ${template}`;
  };

  // Requests the page has sent and not yet received in full (the browser's view, not the route's).
  const open = new Set<Request>();
  const api = (request: Request) => new URL(request.url()).pathname.startsWith('/admin/v1/');
  page.on('request', (request) => {
    if (api(request)) open.add(request);
  });
  page.on('requestfinished', (request) => open.delete(request));
  page.on('requestfailed', (request) => open.delete(request));

  await page.route('**/admin/v1/**', async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const operation = operationOf(request.method(), path);
    // One answer and the connection closes; `retry` keeps the browser from asking again.
    if (operation === 'GET /admin/v1/stream' && !overrides[operation]) {
      const events = state.streamEvents.map(
        (type) =>
          `event: ${type}\ndata: ${JSON.stringify({ type, data: {}, at: new Date().toISOString() })}\n\n`,
      );
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `retry: 3600000\n\n${events.join('')}`,
      });
      return;
    }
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
      query: url.search.slice(1),
      body,
      idempotencyKey: (await request.headerValue('idempotency-key')) ?? null,
      ifMatch: (await request.headerValue('if-match')) ?? null,
    });
    // `dropNext`: the request is recorded, then the connection drops with no answer.
    if ((drops[operation] ?? 0) > 0) {
      drops[operation] = (drops[operation] ?? 0) - 1;
      await route.abort('connectionreset');
      return;
    }
    const handler = overrides[operation] ?? DEFAULTS[operation];
    const answer = handler
      ? await handler(body, state, path, url.searchParams)
      : problem(404, 'not_found', { detail: `No fake for ${operation}` });
    await route.fulfill({
      status: answer.status,
      // The API's clock: this process's, moved on with the page's by `forwardClock`.
      headers: {
        date: new Date(Date.now() + state.clockAhead).toUTCString(),
        ...answer.headers,
      },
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
    dropNext: (operation) => {
      drops[operation] = (drops[operation] ?? 0) + 1;
    },
    keys: (operation) =>
      state.calls
        .filter((call) => operationOf(call.method, call.path) === operation)
        .map((call) => call.idempotencyKey),
    sent: (operation) =>
      state.calls
        .filter((call) => operationOf(call.method, call.path) === operation)
        .map((call) => call.body),
    settled: () => expect.poll(() => open.size, { message: 'API requests still open' }).toBe(0),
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
