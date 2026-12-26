import { describe, expect, test } from 'bun:test';
import { ADMIN_PERMISSION_EXTENSION, PROBLEM_CODES_EXTENSION } from '@1minitman/contracts/routes';
import { buildOpenApiDocument, createApp } from '../app';
import { createAdminGuards, denyAllAdminAuthPorts, type AdminAuthPorts } from '../platform/auth';
import { denyAllAuth } from '../platform/auth/deny-all';
import { testAppDeps } from '../platform/observability/test-support';

// P-0969 (TRX-744; GAP-MOD19-14): the admin pipeline's scope step (MOD-01 rule 2) refuses an admin
// who holds a route's permission only in a narrower scope with 404 `not_found` on every unscoped
// route. Every permissioned admin route now declares it (`derive-responses.ts`). This test is the
// proof: an admin holding every permission in a country scope only calls each permissioned admin
// operation; each that the guard refuses with 404 `not_found` declares it in its own contract.

const ADMIN = '0190a5a0-0000-7000-8000-0000000000a9';
const SESSION = '0190a5a0-0000-7000-8000-0000000000aa';
const ID = '0190a5a0-0000-7000-8000-000000000001';

/** A signed-in, active admin who holds every permission, in a country scope only. */
const scopeOnly: AdminAuthPorts = {
  ...denyAllAdminAuthPorts(),
  // P-1042: the guard's reason step is proved in reason-check.integration.test.ts.
  reason: () => Promise.resolve({ allow: true as const }),
  session: () =>
    Promise.resolve({ allow: true, principal: { adminId: ADMIN, sessionId: SESSION } as never }),
  status: () => Promise.resolve({ allow: true }),
  permission: () => Promise.resolve({ allow: true }),
  // As `pipeline-ports.ts`: a scoped route matches its target itself; any other needs global.
  scope: ({ scoped }) =>
    Promise.resolve(scoped ? { allow: true } : { allow: false, code: 'not_found' as const }),
  ip: () => Promise.resolve({ allow: true }),
  reauth: () => Promise.resolve({ allow: true }),
};

type Operation = Record<string, unknown> & {
  responses?: Record<string, Record<string, unknown>>;
};

describe('admin scope refusals are declared (P-0969, GAP-MOD19-14)', () => {
  test('every permissioned admin operation the scope step refuses with 404 not_found declares it', async () => {
    const deps = testAppDeps();
    deps.surfaces = {
      ...deps.surfaces,
      auth: { member: denyAllAuth().member, admin: createAdminGuards(scopeOnly) },
    };
    const app = createApp(deps);
    const doc = buildOpenApiDocument(deps, 'admin') as unknown as {
      paths: Record<string, Record<string, Operation>>;
    };
    const refused: string[] = [];
    const undeclared: string[] = [];
    for (const [template, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (
          op[ADMIN_PERMISSION_EXTENSION] === null ||
          op[ADMIN_PERMISSION_EXTENSION] === undefined
        ) {
          continue;
        }
        // P-0993: the document's paths carry `/admin/v1` already. Prefixing it again sent every
        // request to the not-found handler, whose 404 `not_found` passed for a scope refusal, so
        // this test proved nothing until then.
        if (!template.startsWith('/admin/v1/')) continue;
        const path = template.replace(/\{[^}]+\}/g, ID);
        const verb = method.toUpperCase();
        const res = await app.request(path, {
          method: verb,
          headers: {
            'content-type': 'application/json',
            'idempotency-key': crypto.randomUUID(),
            'if-match': '"0"',
          },
          ...(verb === 'GET' || verb === 'HEAD' ? {} : { body: '{}' }),
        });
        if (res.status !== 404) continue;
        const body = (await res.json().catch(() => ({}))) as { type?: string };
        if (!String(body.type ?? '').endsWith(':not_found')) continue;
        const name = `${verb} ${template}`;
        refused.push(name);
        const codes = (op.responses?.['404']?.[PROBLEM_CODES_EXTENSION] ?? []) as string[];
        if (!codes.includes('not_found')) undeclared.push(name);
      }
    }
    // Most admin routes are unscoped: a run that reached none proves nothing. The floor is set
    // under the 431 refusals the scope step gave on 25 Dec 2026 (P-0993), so a wiring mistake that
    // misses the routes fails here.
    expect(refused.length).toBeGreaterThan(300);
    expect(undeclared).toEqual([]);
  });
});
