import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createApp, type AppDeps } from '../../app';
import { createCheckReadiness } from '../../modules/system';
import { createTestNotifications } from '../../modules/notifications';
import { FORM_POLICIES, unwiredFormTimings } from '../../modules/public-forms';
import { createAdminGuards, createMemberGuards, type MemberAuthPorts } from '../auth';
import { denyAllAdminAuthPorts } from '../auth/admin';
import { createRouter } from '../http/router';
import { createMemoryIdempotencyStore } from '../idempotency';
import { createLogger } from '../logger';
import { createInMemoryRealtime } from '../realtime';
import { createMemoryWebhookStore, createWebhookIntake, pendingRowWebhookQueue } from '../webhooks';
import { rateLimit } from './middleware';
import type { RateLimitPolicy } from './policies';
import type { RateLimiter, RateLimits } from './index';

// P-1050 (TRX-826): a contract's `x-rate-limit-policy` is what a route promises; this proves the
// promise is kept. Every member and public operation that names a policy is called once through
// the real app, with a member token that passes and a limiter that records each policy counted;
// the named policy must be among them. A few policies are counted inside a service, after the
// body and the database have been read: those are listed below with the test that proves them.

const OPENAPI = join(import.meta.dir, '../../../../../packages/contracts/openapi');

interface Operation {
  method: string;
  path: string;
  policy: string;
}

/** Every operation of the member and public documents that names a policy. */
const declared = (): Operation[] => {
  const files = [
    ...readdirSync(join(OPENAPI, 'member'))
      .filter((name) => name.startsWith('paths-'))
      .map((name) => join(OPENAPI, 'member', name)),
    join(OPENAPI, 'public.json'),
  ];
  const out: Operation[] = [];
  for (const file of files) {
    const document = JSON.parse(readFileSync(file, 'utf8')) as {
      paths?: Record<string, Record<string, Record<string, unknown>>>;
    };
    const paths =
      document.paths ?? (document as Record<string, Record<string, Record<string, unknown>>>);
    for (const [path, operations] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(operations ?? {})) {
        const policy = operation?.['x-rate-limit-policy'];
        if (typeof policy === 'string') out.push({ method: method.toUpperCase(), path, policy });
      }
    }
  }
  return out;
};

/** Policies counted in a service once the request has been read, each with its proof. */
export const SERVICE_ENFORCED: Readonly<Record<string, string>> = {
  'POST /v1/auth/email/verify otp.verify.email':
    'member-identity: otp-service counts wrong codes (otp-service.test.ts)',
  'POST /v1/verification/phone/confirm otp.verify.sms':
    'member-identity: otp-service counts wrong codes (otp-service.test.ts)',
  'POST /v1/groups/{id}/messages group_messages.user':
    'groups: groups-messages counts each post (groups-messages.test.ts)',
  'POST /v1/conversations/{id}/messages messages.user':
    'messaging: send counts messages.user and messages.daily per message (send.test.ts)',
  'POST /public/v1/email/unsubscribe public.unsubscribe.token':
    'notifications: the handler counts per link once the token is read (email-unsubscribe.integration.test.ts)',
  'POST /public/v1/email/unsubscribe/status public.unsubscribe.token':
    'notifications: the handler counts per link once the token is read (email-unsubscribe.integration.test.ts)',
  'POST /public/v1/waitlist/unsubscribe public.unsubscribe.token':
    'waitlist: the handler counts per link once the token is read (waitlist-routes.test.ts, P-1178)',
};

const ID = '0190a000-0000-7000-8000-000000000001';
const ORIGIN = 'https://www.example.test';

/** Calls each operation once and answers the ones whose policy was never counted. */
export const unenforced = async (
  app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  operations: readonly Operation[],
  counted: string[],
): Promise<string[]> => {
  const missing: string[] = [];
  for (const operation of operations) {
    counted.length = 0;
    const url = operation.path.replace(/\{[^}]+\}/g, ID);
    await app.request(url, {
      method: operation.method,
      headers: {
        authorization: 'Bearer good',
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.9',
        'idempotency-key': ID,
        origin: ORIGIN,
      },
      ...(operation.method === 'GET' ? {} : { body: '{}' }),
    });
    if (!counted.includes(operation.policy)) {
      missing.push(`${operation.method} ${operation.path} ${operation.policy}`);
    }
  }
  return missing;
};

/** A limiter that allows everything and notes each policy counted. */
const recording = (counted: string[]): RateLimits => {
  const limiter: RateLimiter = {
    consume: (keys) => {
      counted.push(keys.counter.split(':')[1] ?? '');
      return Promise.resolve({ outcome: 'allowed', remaining: 1_000_000, retryAfterSeconds: 0 });
    },
    lockRemaining: () => Promise.resolve(0),
  };
  const policyFor = (key: string): RateLimitPolicy => ({
    key,
    scope: 'ip',
    maxRequests: 1_000_000,
    windowSeconds: 60,
    lockoutSeconds: null,
    algorithm: 'fixed_window',
    isActive: true,
  });
  return {
    policies: { get: policyFor, reload: () => Promise.resolve(), loaded: true },
    limiter,
  };
};

const memberPorts: MemberAuthPorts = {
  tokens: {
    verify: (token) =>
      Promise.resolve(token === 'good' ? { memberId: ID, sessionId: ID, clientKind: 'app' } : null),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(true) },
  accountStatus: { statusOf: () => Promise.resolve('active') },
};

const appWith = (rateLimits: RateLimits) => {
  const logger = createLogger('error');
  const deps: AppDeps = {
    env: {
      APP_ENV: 'local',
      APP_VERSION: 'test',
      CORS_ALLOWED_ORIGINS: [],
      ORIGIN_SHARED_SECRET: '',
    },
    logger,
    checkReadiness: createCheckReadiness({
      database: { name: 'database', ping: () => Promise.resolve() },
      redis: { name: 'redis', ping: () => Promise.resolve() },
      migrations: { name: 'migrations', ping: () => Promise.resolve() },
    }),
    surfaces: {
      rateLimits,
      auth: {
        member: createMemberGuards(memberPorts),
        admin: createAdminGuards(denyAllAdminAuthPorts()),
      },
      idempotency: createMemoryIdempotencyStore(),
      realtime: createInMemoryRealtime(logger),
      webhooks: createWebhookIntake({
        store: createMemoryWebhookStore(),
        queue: pendingRowWebhookQueue,
        logger,
      }),
      notifications: createTestNotifications().notifications,
      adminAccess: { readMe: () => Promise.resolve(null) },
      // The website's origin, so a form passes its CSRF check and reaches its limit.
      publicForms: { allowedOrigins: [ORIGIN], tokens: null, timings: unwiredFormTimings },
      // Forms open (no maintenance), so each form reaches its limit.
      siteConfig: {
        read: () => Promise.reject(new Error('not read here')),
        formGate: () => Promise.resolve({ open: true, retryAfterSeconds: 0 }),
      } as never,
    },
  };
  return createApp(deps);
};

describe('every policy a contract names is counted on its route (P-1050)', () => {
  test('the member and public surfaces keep every promise', async () => {
    const counted: string[] = [];
    const app = appWith(recording(counted));
    const operations = declared();
    expect(operations.length).toBeGreaterThan(40);
    const missing = (await unenforced(app, operations, counted)).filter(
      (op) => !(op in SERVICE_ENFORCED),
    );
    expect(missing).toEqual([]);
  });

  test('controls: a wired route passes, a route that names a policy it never counts is caught', async () => {
    const counted: string[] = [];
    const limits = recording(counted);
    const app = createRouter();
    app.on('POST', '/wired', rateLimit(limits, 'test.wired'));
    app.post('/wired', (c) => c.body(null, 204));
    // The negative control exists only here, never in the real route table.
    app.post('/unwired', (c) => c.body(null, 204));
    const operations = [
      { method: 'POST', path: '/wired', policy: 'test.wired' },
      { method: 'POST', path: '/unwired', policy: 'test.unwired' },
    ];
    expect(await unenforced(app, operations, counted)).toEqual(['POST /unwired test.unwired']);
  });

  test('every service-enforced entry is still declared, so the list cannot go stale', () => {
    const named = new Set(declared().map((op) => `${op.method} ${op.path} ${op.policy}`));
    expect(Object.keys(SERVICE_ENFORCED).filter((op) => !named.has(op))).toEqual([]);
  });

  test('every device-scoped limit is paired with an address or account limit on its route', async () => {
    // A device id is supplied by the client: a caller who changes it gets a fresh allowance, so a
    // device limit never stands alone (P-1047 M5). The pairs, and the seeded device policies:
    const PAIRED: Readonly<Record<string, Operation>> = {
      'signup.device': { method: 'POST', path: '/v1/auth/email/start', policy: 'signup.ip' },
    };
    const migrations = join(import.meta.dir, '../../../../../packages/db/migrations');
    const seeded = new Set<string>();
    for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql'))) {
      const text = readFileSync(join(migrations, file), 'utf8');
      for (const match of text.matchAll(/\(\s*'([a-z0-9_]+\.[a-z0-9_.]+)'\s*,\s*'device'\s*,/g)) {
        seeded.add(match[1]!);
      }
    }
    expect([...seeded].sort()).toEqual(Object.keys(PAIRED).sort());
    const counted: string[] = [];
    const app = appWith(recording(counted));
    expect(await unenforced(app, Object.values(PAIRED), counted)).toEqual([]);
  });
});

// P-1051 (TRX-827): the other direction. Every policy key the API counts by name, on a route
// (`rateLimit`, `enforceRateLimit`) or in a handler or service (`checkRateLimit`, a counter's
// `hit`, an injected `limit`), is seeded in rate_limit_policies with the scope the code counts it
// by: a key with no row is never enforced, and a row of another scope counts the wrong subject.
// Keys handed on by a generic helper (`policy`, `policyKey`) are named by their callers, which are
// read here; the per-form caps are read from FORM_POLICIES.

const API_SRC = join(import.meta.dir, '../..');
const MIGRATIONS = join(import.meta.dir, '../../../../../packages/db/migrations');

/** The scope each counted key's subject is resolved by in the code. */
const COUNTED_SCOPES: Readonly<Record<string, string>> = {
  'admin.abuse_rule_test': 'account',
  'admin.search': 'account',
  'admin.test_send': 'account',
  'billing.checkout': 'account',
  'billing.reads': 'account',
  'billing.restore': 'account',
  'billing.trial': 'account',
  'calls.user': 'account',
  'chat.actions': 'account',
  'chat.typing': 'account',
  'discovery.count': 'account',
  'events.user': 'account',
  'export.user': 'account',
  'feedback.send': 'account',
  'group_messages.user': 'account',
  'login.account': 'account',
  'login.account_ip': 'account',
  'login.ip': 'ip',
  'media.complete': 'account',
  'media.upload': 'account',
  'member.location': 'account',
  'messages.user': 'account',
  'otp.phone_start.ip': 'ip',
  'otp.verify.ip': 'ip',
  'privacy.request': 'account',
  'public.forms': 'ip',
  'public.forms.careers_apply': 'ip',
  'public.forms.contact': 'ip',
  'public.forms.investor_contact': 'ip',
  'public.forms.newsletter': 'ip',
  'public.forms.story_submission': 'ip',
  'public.forms.waitlist': 'ip',
  'public.unsubscribe.ip': 'ip',
  'public.unsubscribe.token': 'account',
  'reactions.user': 'account',
  'reports.user': 'account',
  'reset.start.global': 'global',
  'reset.start.ip': 'ip',
  'safety.help': 'account',
  'share.read': 'ip',
  'signup.device': 'device',
  'signup.ip': 'ip',
  'sms.country': 'country',
  'sms.global': 'global',
  'stories.partner_mail': 'ip',
  'support.messages': 'account',
  'trusted_contacts.add': 'account',
  'verify_phone.account': 'account',
  'verify_phone.confirm.account': 'account',
  'verify_phone.ip': 'ip',
  'webhooks.inbound': 'ip',
};

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });

/** A file's code without its comment lines (examples in doc comments are not wiring). */
const codeOf = (path: string) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n');

const KEY_ARG = String.raw`('[a-z0-9_.]+'|[A-Z][A-Z0-9_]*)`;
const COUNTING_CALLS = [
  String.raw`\brateLimit\(\s*[^,()]+,\s*`,
  String.raw`\benforceRateLimit\(\s*c\s*,\s*[^,()]+,\s*`,
  String.raw`\bcheckRateLimit\(\s*[^,()]+,\s*`,
  String.raw`\brefuseOverLimit\(\s*[^,()]+,\s*`,
  String.raw`\bformLimit\(\s*[^,()]+,\s*`,
  String.raw`\.hit\(\s*`,
].map((call) => new RegExp(call + KEY_ARG, 'g'));
// An injected `limit('policy', subject)` names its key as a literal (a query's `.limit(n)` never).
COUNTING_CALLS.push(/\blimit\(\s*('[a-z0-9_]+\.[a-z0-9_.]+')/g);

/** Every policy key the API's code counts by name, from a literal or a named constant. */
const countedKeys = () => {
  const files = sourceFiles(API_SRC).map(codeOf);
  const constants = new Map<string, string>();
  for (const code of files) {
    for (const m of code.matchAll(/\bconst ([A-Z][A-Z0-9_]*)\s*=\s*'([a-z0-9_]+\.[a-z0-9_.]+)'/g)) {
      constants.set(m[1]!, m[2]!);
    }
  }
  const keys = new Set<string>(Object.values(FORM_POLICIES));
  const unresolved: string[] = [];
  for (const code of files) {
    for (const call of COUNTING_CALLS) {
      for (const m of code.matchAll(call)) {
        const arg = m[1]!;
        const key = arg.startsWith("'") ? arg.slice(1, -1) : constants.get(arg);
        if (key === undefined) unresolved.push(arg);
        else keys.add(key);
      }
    }
  }
  return { keys, unresolved };
};

/** Each seeded policy's scope, from the migrations' INSERT INTO rate_limit_policies rows. */
const seededScopes = () => {
  const scopes = new Map<string, string>();
  for (const file of readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    const text = readFileSync(join(MIGRATIONS, file), 'utf8');
    const rows =
      /\(\s*'([a-z0-9_]+\.[a-z0-9_.]+)'\s*,\s*'(ip|device|account|phone|email|account_ip|country|global)'\s*,\s*\d+\s*,/g;
    for (const m of text.matchAll(rows)) scopes.set(m[1]!, m[2]!);
  }
  return scopes;
};

describe('every policy counted in code is seeded, with its scope (P-1051)', () => {
  test('each key the API counts by name has a row of the scope the code counts it by', () => {
    const { keys, unresolved } = countedKeys();
    expect(unresolved).toEqual([]);
    // The list above is the code's: a new counted key is added there with its scope.
    expect([...keys].sort()).toEqual(Object.keys(COUNTED_SCOPES).sort());
    const seeded = seededScopes();
    const wrong = [...keys]
      .filter((key) => seeded.get(key) !== COUNTED_SCOPES[key])
      .map(
        (key) => `${key}: counted by ${COUNTED_SCOPES[key]}, seeded ${seeded.get(key) ?? 'never'}`,
      );
    expect(wrong).toEqual([]);
  });

  test('controls: the scan finds a key on a route, through a constant, and refuses one it cannot read', () => {
    const sample = [
      "router.on('POST', '/x', rateLimit(deps.rateLimits, 'test.literal'));",
      'const TEST_POLICY = ' + "'test.constant';",
      'await enforceRateLimit(c, deps.rateLimits, TEST_POLICY, id);',
    ].join('\n');
    const found = COUNTING_CALLS.flatMap((call) => [...sample.matchAll(call)].map((m) => m[1]));
    expect(found.sort()).toEqual(["'test.literal'", 'TEST_POLICY']);
    // A seeded row's scope is read from the row, not from the description.
    expect(seededScopes().get('otp.verify.ip')).toBe('ip');
    expect(seededScopes().get('calls.user')).toBe('account');
  });
});
