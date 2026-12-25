import { describe, expect, test } from 'bun:test';
import { PROBLEM_CODES_EXTENSION } from '@1minitman/contracts/routes';
import { buildOpenApiDocument, createApp } from '../app';
import { createAdminGuards, denyAllAdminAuthPorts, type AdminAuthPorts } from '../platform/auth';
import { denyAllAuth } from '../platform/auth/deny-all';
import { testAppDeps } from '../platform/observability/test-support';

// P-0993 (TRX-768; GAP-MOD00-13): TRX-012 requires `Idempotency-Key` on every admin write. The key
// is attached route by route (`idempotent(deps.idempotency)`, `surfaces/index.ts`), so nothing
// proved that no write was missed. This test is the proof, in the manner of P-0969's: an admin
// holding every permission in the global scope calls each admin write operation (POST, PUT, PATCH,
// DELETE) with no key; each must refuse with `idempotency_key_required` and declare it.

const ADMIN = '0190a5a0-0000-7000-8000-0000000000a9';
const SESSION = '0190a5a0-0000-7000-8000-0000000000aa';
const ID = '0190a5a0-0000-7000-8000-000000000001';

/** A signed-in, active admin who holds every permission, in the global scope. */
const everything: AdminAuthPorts = {
  ...denyAllAdminAuthPorts(),
  session: () =>
    Promise.resolve({ allow: true, principal: { adminId: ADMIN, sessionId: SESSION } as never }),
  status: () => Promise.resolve({ allow: true }),
  permission: () => Promise.resolve({ allow: true }),
  scope: () => Promise.resolve({ allow: true }),
  ip: () => Promise.resolve({ allow: true }),
  reauth: () => Promise.resolve({ allow: true }),
};

type Operation = Record<string, unknown> & {
  responses?: Record<string, Record<string, unknown>>;
};

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Exempt (coordinator, 25 Dec 2026): a replay of these changes nothing a key would protect.
const SIGN_IN =
  'sign-in and session steps: their own codes, nonces and tokens carry the replay protection';
const READ =
  'a read sent as POST: it changes nothing but an appended audit row, so a replay is harmless';

/** Admin writes that need no Idempotency-Key, each with why. */
const EXEMPT: Record<string, string> = {
  'POST /admin/v1/auth/password': SIGN_IN,
  'POST /admin/v1/auth/mfa/totp': SIGN_IN,
  'POST /admin/v1/auth/recovery-code': SIGN_IN,
  'POST /admin/v1/auth/mfa/webauthn/options': SIGN_IN,
  'POST /admin/v1/auth/mfa/webauthn/verify': SIGN_IN,
  'POST /admin/v1/invites/{token}/accept': SIGN_IN,
  'POST /admin/v1/auth/sign-out': SIGN_IN,
  'POST /admin/v1/auth/keep-alive': SIGN_IN,
  'POST /admin/v1/auth/step-up/webauthn/options': SIGN_IN,
  'POST /admin/v1/auth/step-up': SIGN_IN,
  'POST /admin/v1/templates/{code}/preview': READ,
  'POST /admin/v1/privacy/requests/{id}/reveal': READ,
  'POST /admin/v1/privacy/requests/{id}/evidence/{evidenceId}/view': READ,
  'POST /admin/v1/email-suppressions/search': READ,
  'POST /admin/v1/age-checks/{id}/document': READ,
  'POST /admin/v1/reports/{id}/evidence': READ,
  'POST /admin/v1/appeals/{id}/evidence': READ,
  'POST /admin/v1/members/{id}/pii/reveal': READ,
  'POST /admin/v1/members/search': READ,
  'POST /admin/v1/abuse-rules/{id}/test': READ,
};

/**
 * Writes that check who may act, or that a vendor is set, before the key: the right order (a
 * refusal never spends the key). The harness cannot meet those checks for every route at once,
 * so these four are proven by the next test, with their checks met.
 */
const CHECKED_FIRST = [
  'POST /admin/v1/security-alerts/{alert_id}/respond',
  'POST /admin/v1/exports/{id}/download-link',
  'POST /admin/v1/risk/devices/{hash}/ban',
  'POST /admin/v1/risk/devices/{hash}/unban',
];

/**
 * Writes with no Idempotency-Key guard today: real defects, fixed by P-0994 (TRX-769;
 * coordinator, 25 Dec 2026). The list only shrinks: a route that starts refusing and declaring
 * must leave it, or this test fails.
 */
const PENDING = [
  'POST /admin/v1/offers/{id}/publish',
  'PATCH /admin/v1/support/tickets/{id}',
  'PATCH /admin/v1/help/categories/{id}',
  'PATCH /admin/v1/help/articles/{id}',
  'PATCH /admin/v1/support/macros/{id}',
  'PATCH /admin/v1/research/studies/{id}',
  'PATCH /admin/v1/research/studies/{id}/tasks/{taskId}',
  'PATCH /admin/v1/research/participants/{id}',
  'PATCH /admin/v1/research/sessions/{id}',
  'PUT /admin/v1/research/sessions/{id}/task-results',
  'PATCH /admin/v1/research/findings/{id}',
  'PATCH /admin/v1/analytics/reports/{id}',
  'DELETE /admin/v1/analytics/reports/{id}',
  'PATCH /admin/v1/analytics/schedules/{id}',
  'DELETE /admin/v1/analytics/schedules/{id}',
];

/** A write with no key: whether it was refused, and whether its contract declares the refusal. */
const callWithoutKey = async (
  app: ReturnType<typeof createApp>,
  template: string,
  verb: string,
  op: Operation,
) => {
  const res = await app.request(template.replace(/\{[^}]+\}/g, ID), {
    method: verb,
    headers: { 'content-type': 'application/json', 'if-match': '"0"' },
    body: '{}',
  });
  const body = (await res.json().catch(() => ({}))) as { type?: string };
  return {
    refused: String(body.type ?? '').endsWith(':idempotency_key_required'),
    declared: Object.values(op.responses ?? {}).some((r) =>
      ((r[PROBLEM_CODES_EXTENSION] ?? []) as string[]).includes('idempotency_key_required'),
    ),
  };
};

const adminDoc = (deps: ReturnType<typeof testAppDeps>) =>
  buildOpenApiDocument(deps, 'admin') as unknown as {
    paths: Record<string, Record<string, Operation>>;
  };

describe('every admin write requires Idempotency-Key (P-0993, GAP-MOD00-13)', () => {
  test('each admin write refuses a missing key and declares it, but the exempt, checked-first and pending lists', async () => {
    const deps = testAppDeps();
    deps.surfaces = {
      ...deps.surfaces,
      auth: { member: denyAllAuth().member, admin: createAdminGuards(everything) },
    };
    const app = createApp(deps);
    const failing: string[] = [];
    let writes = 0;
    let refused = 0;
    for (const [template, methods] of Object.entries(adminDoc(deps).paths)) {
      // The document's paths carry the surface's base path already; the system routes do not.
      if (!template.startsWith('/admin/v1/')) continue;
      for (const [method, op] of Object.entries(methods)) {
        const verb = method.toUpperCase();
        if (!WRITES.has(verb)) continue;
        writes += 1;
        const answer = await callWithoutKey(app, template, verb, op);
        if (answer.refused) refused += 1;
        if (!(answer.refused && answer.declared)) failing.push(`${verb} ${template}`);
      }
    }
    // A run that reached no route proves nothing (paths, guards or the app wrong).
    expect(writes).toBeGreaterThan(300);
    expect(refused).toBeGreaterThan(300);
    // Exactly these fail: nothing new, and nothing listed that now passes.
    expect(failing.sort()).toEqual([...Object.keys(EXEMPT), ...CHECKED_FIRST, ...PENDING].sort());
  });
  test('the four checked first refuse a missing key once their checks pass', async () => {
    const deps = testAppDeps();
    deps.surfaces = {
      ...deps.surfaces,
      auth: { member: denyAllAuth().member, admin: createAdminGuards(everything) },
      adminAccess: {
        ...deps.surfaces.adminAccess,
        // The caller's own export, whose permission the admin holds.
        exports: { permissionOf: () => Promise.resolve('audit.export') } as never,
        // The caller's own alert: no reason or step-up needed before the key.
        signIn: {
          securityAlerts: { access: () => Promise.resolve({ ok: true, own: true }) },
        } as never,
      },
      // A global scope for `users.ban`.
      safetyRisk: { scopesOf: () => Promise.resolve([{ kind: 'global' }]) } as never,
    };
    const app = createApp(deps);
    const doc = adminDoc(deps);
    for (const name of CHECKED_FIRST) {
      const [verb, template] = name.split(' ') as [string, string];
      const op = doc.paths[template]![verb.toLowerCase()]!;
      expect({ name, ...(await callWithoutKey(app, template, verb, op)) }).toEqual({
        name,
        refused: true,
        declared: true,
      });
    }
  });
});
