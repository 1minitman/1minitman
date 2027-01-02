import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SURFACE_NAMES } from '@1minitman/contracts';
import {
  BUILD_STATUS_EXTENSION,
  DEFAULT_MEMBER_STATUSES,
  memberStatusRefusal,
  PROBLEM_CODES_EXTENSION,
} from '@1minitman/contracts/routes';
import { createApp } from '../app';
import { OPENAPI_DEFAULT_VERSION, openApiDeps, openApiDocuments } from '../cli/openapi-documents';
import {
  type AccountStatus,
  createMemberGuards,
  DEFAULT_MEMBER_STATUSES as GUARD_DEFAULT_STATUSES,
  statusRefusal,
} from '../platform/auth/member';

/*
 * GAP-MOD19-12, GAP-MOD19-13 (P-0604, TRX-389): every answer the member guard can give a route is
 * one the route declares. The real app runs with stub guard ports in each refusal state; any
 * guard answer an operation does not declare for that status fails the test.
 */

const MEMBER_ID = '00000000-0000-7000-8000-000000000001';
const SESSION_ID = '00000000-0000-7000-8000-000000000002';
const ANY_ID = '00000000-0000-7000-8000-0000000000aa';
const PROBLEM_TYPE = 'tag:1minitman.com,2026:problem:';

/** The codes only the guards answer, with the ones a handler may also raise (checked one way). */
const GUARD_CODES = new Set([
  'unauthenticated',
  'session_expired',
  'dependency_unavailable',
  'onboarding_incomplete',
  'suspended',
  'deletion_state',
  'illegal_state',
  'reauth_required',
]);

interface Scenario {
  name: string;
  status: AccountStatus | null | 'down';
  denied?: boolean | 'down';
  recent?: boolean | 'down';
}

const SCENARIOS: Scenario[] = [
  { name: 'onboarding', status: 'onboarding' },
  { name: 'suspended', status: 'suspended' },
  { name: 'banned', status: 'banned' },
  { name: 'deletion pending', status: 'deletion_pending' },
  { name: 'deleted', status: null },
  { name: 'status unreadable', status: 'down' },
  { name: 'revoked session', status: 'active', denied: true },
  { name: 'denylist unreadable', status: 'active', denied: 'down' },
  { name: 'outside the re-auth window', status: 'active', recent: false },
  { name: 're-auth window unreadable', status: 'active', recent: 'down' },
];

const fails = (error = new Error('stub store down')) => Promise.reject(error);

const appIn = (scenario: Scenario) => {
  const deps = openApiDeps(OPENAPI_DEFAULT_VERSION);
  const member = createMemberGuards({
    tokens: {
      verify: () =>
        Promise.resolve({ memberId: MEMBER_ID, sessionId: SESSION_ID, clientKind: 'app' }),
    },
    denyList: {
      isDenied: () => (scenario.denied === 'down' ? fails() : Promise.resolve(!!scenario.denied)),
    },
    recentAuth: {
      isRecent: () =>
        scenario.recent === 'down' ? fails() : Promise.resolve(scenario.recent ?? true),
    },
    accountStatus: {
      statusOf: () => (scenario.status === 'down' ? fails() : Promise.resolve(scenario.status)),
    },
  });
  return createApp({
    ...deps,
    surfaces: { ...deps.surfaces, auth: { ...deps.surfaces.auth, member } },
  });
};

interface MemberOperation {
  key: string;
  method: string;
  url: string;
  declared: (status: number) => string[];
}

/** Every built operation that takes a member access token, on every surface. */
const memberOperations = (): MemberOperation[] => {
  const docs = openApiDocuments(OPENAPI_DEFAULT_VERSION);
  return SURFACE_NAMES.flatMap((surface) =>
    Object.entries(docs.surfaces[surface].paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item as Record<string, Record<string, unknown>>).flatMap(([method, op]) => {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) return [];
        if (op[BUILD_STATUS_EXTENSION] === 'not-built') return [];
        if (!JSON.stringify(op.security ?? []).includes('memberToken')) return [];
        const responses = (op.responses ?? {}) as Record<string, Record<string, unknown>>;
        return [
          {
            key: `${method.toUpperCase()} ${path}`,
            method: method.toUpperCase(),
            url: path.replace(/\{[^}]+\}/g, ANY_ID),
            declared: (status: number) =>
              (responses[String(status)]?.[PROBLEM_CODES_EXTENSION] as string[] | undefined) ?? [],
          },
        ];
      }),
    ),
  );
};

const answerOf = async (app: ReturnType<typeof createApp>, op: MemberOperation) => {
  const res = await app.request(op.url, {
    method: op.method,
    headers: {
      authorization: 'Bearer stub',
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    },
    ...(op.method === 'GET' || op.method === 'DELETE' ? {} : { body: '{}' }),
  });
  const type = res.headers.get('content-type')?.includes('json')
    ? String(((await res.json()) as { type?: unknown }).type ?? '')
    : (await res.body?.cancel(), '');
  return {
    status: res.status,
    code: type.startsWith(PROBLEM_TYPE) ? type.slice(PROBLEM_TYPE.length) : '',
  };
};

/** The statuses the guard refuses with a status refusal, and those refusals. */
const REFUSING_STATUSES = ['onboarding', 'suspended', 'banned', 'deletion_pending'] as const;
const STATUS_REFUSALS = new Set<string>(
  REFUSING_STATUSES.map((status) => memberStatusRefusal(status)),
);

/**
 * A status refusal a route declares although its guard admits every status that maps to it,
 * because the route's own handler answers it, with why. Shrink-only.
 */
const HANDLER_ANSWERS: Record<string, string> = {
  'POST /v1/me/onboarding/complete onboarding_incomplete':
    'answers 409 until every step is saved (MOD-03-API-03)',
  'POST /v1/me/deletion deletion_state':
    'definer refuses suspended/banned (coordinator ruling 16 Dec, routed to privacy request) (MOD-16-API-04)',
  'DELETE /v1/me/deletion deletion_state':
    'definer refuses when nothing is scheduled (MOD-16-API-04)',
  'PUT /v1/me/privacy/marketing suspended':
    'the guard admits every signed-in status so a withdrawal is never refused; a grant by a suspended or banned member is refused by the handler (P-1485)',
  'PUT /v1/me/privacy/marketing deletion_state':
    'a grant by a member with a scheduled deletion is refused by the handler (P-1485)',
};

describe('the member guard against every route contract (GAP-MOD19-12, P-0604)', () => {
  test("the API guard's defaults and refusals are the contracts' own objects", () => {
    expect(GUARD_DEFAULT_STATUSES).toBe(DEFAULT_MEMBER_STATUSES);
    expect(statusRefusal).toBe(memberStatusRefusal);
  });

  test('every answer the guard can give a route is one the route declares', async () => {
    const operations = memberOperations();
    expect(operations.length).toBeGreaterThan(100);
    const undeclared: string[] = [];
    for (const scenario of SCENARIOS) {
      const app = appIn(scenario);
      for (const op of operations) {
        const { status, code } = await answerOf(app, op);
        if (GUARD_CODES.has(code) && !op.declared(status).includes(code)) {
          undeclared.push(`${op.key}: ${status} ${code} (${scenario.name})`);
        }
      }
    }
    expect(undeclared).toEqual([]);
  }, 60_000);

  // The other way for the refusals only the guard decides (#598 review): a route declares one only
  // when some status it refuses maps to it. `suspended` stays right on a route that admits
  // suspended members but refuses banned ones, which the guard answers the same way.
  test('a route declares a status refusal only when its guard can answer it', async () => {
    const operations = memberOperations();
    const reached = new Map<string, Set<string>>();
    for (const status of REFUSING_STATUSES) {
      const app = appIn({ name: status, status });
      for (const op of operations) {
        const { code } = await answerOf(app, op);
        if (!reached.has(op.key)) reached.set(op.key, new Set());
        if (STATUS_REFUSALS.has(code)) reached.get(op.key)!.add(code);
      }
    }
    const wrong = operations.flatMap((op) =>
      [...STATUS_REFUSALS].flatMap((code) => {
        const status = code === 'suspended' ? 403 : 409;
        const declaredOnly = op.declared(status).includes(code) && !reached.get(op.key)!.has(code);
        return declaredOnly && HANDLER_ANSWERS[`${op.key} ${code}`] === undefined
          ? [`${op.key}: ${status} ${code}`]
          : [];
      }),
    );
    expect(wrong).toEqual([]);
  }, 60_000);

  test('each allow list is a named contracts constant, never a second literal', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return files(path);
        return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
      });
    const literal = /\ballow:\s*\[|memberGuardProblems\(\s*\[/;
    const offenders = [
      ...files(join(import.meta.dirname, '..')),
      ...files(join(import.meta.dirname, '../../../../packages/contracts/src/routes')),
    ].filter((file) => literal.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
