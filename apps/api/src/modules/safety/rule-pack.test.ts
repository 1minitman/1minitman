import { describe, expect, test } from 'bun:test';
import { createMemberGuards } from '../../platform/auth/member';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import {
  buildRulePack,
  mountRulePackRoutes,
  packEtag,
  packVersion,
  type PackSourceRule,
  type RulePackSource,
} from './index';

// MOD-09-API-02b (P-0489, TRX-281), unit level: what the client rule pack holds, its version, and
// the route's ETag, 304 and cache headers.

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const logger = quiet as unknown as Logger;
const ME = '00000000-0000-4000-8000-000000000001';

const rule = (
  over: Partial<PackSourceRule> & Pick<PackSourceRule, 'id' | 'key'>,
): PackSourceRule => ({
  kind: 'keyword',
  pattern: 'admin|support',
  appliesTo: ['nickname'],
  locales: [],
  version: 1,
  ...over,
});

describe('the client rule pack', () => {
  test('holds key, kind, pattern, surfaces and locales by key, and nothing else', () => {
    const pack = buildRulePack([
      rule({ id: 'b', key: 'zeta', pattern: 'b' }),
      rule({
        id: 'a',
        key: 'alpha',
        kind: 'regex',
        pattern: 'x+y',
        appliesTo: ['bio', 'nickname'],
        locales: ['fr'],
      }),
    ]);
    expect(pack.rules).toEqual([
      {
        key: 'alpha',
        kind: 'regex',
        pattern: 'x+y',
        applies_to: ['bio', 'nickname'],
        locales: ['fr'],
      },
      { key: 'zeta', kind: 'keyword', pattern: 'b', applies_to: ['nickname'], locales: [] },
    ]);
    expect(JSON.stringify(pack)).not.toMatch(/"id"|"name"|"threshold"|"action"/);
  });

  test('rule 29: a regex the complexity check refuses is not served', () => {
    const pack = buildRulePack([
      rule({ id: 'a', key: 'bad', kind: 'regex', pattern: 'a*a*b' }),
      rule({ id: 'b', key: 'good', kind: 'regex', pattern: '\\d*x' }),
    ]);
    expect(pack.rules.map((r) => r.key)).toEqual(['good']);
  });

  test('the version is the (id, version) set: order does not matter; an edit, a new or a removed rule changes it', () => {
    const one = rule({ id: 'a', key: 'k1' });
    const two = rule({ id: 'b', key: 'k2' });
    const base = packVersion([one, two]);
    expect(packVersion([two, one])).toBe(base);
    expect(packVersion([one, { ...two, version: 2 }])).not.toBe(base);
    expect(packVersion([one])).not.toBe(base);
    expect(packVersion([one, two, rule({ id: 'c', key: 'k3' })])).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{32}$/);
    // A refused regex still counts toward the version: fixing it changes the pack.
    const refused = rule({ id: 'c', key: 'k3', kind: 'regex', pattern: 'a*a*b' });
    expect(buildRulePack([one, refused]).version).toBe(packVersion([one, refused]));
    expect(packEtag({ version: base })).toBe(`"${base}"`);
  });
});

describe('GET /v1/abuse-rules/pack', () => {
  const app = (pack?: RulePackSource) => {
    const guards = createMemberGuards({
      tokens: {
        verify: (token) =>
          Promise.resolve(
            token === 'me' ? { memberId: ME, sessionId: ME, clientKind: 'app' } : null,
          ),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(true) },
      accountStatus: { statusOf: () => Promise.resolve('active') },
    });
    const root = createRouter();
    root.use('*', requestContext(logger));
    root.onError(errorHandler);
    root.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountRulePackRoutes(v1, { guards, ...(pack ? { pack } : {}) });
    root.route('/', v1);
    return root;
  };
  const source: RulePackSource = {
    pack: async () => buildRulePack([rule({ id: 'a', key: 'reserved_names' })]),
  };
  const get = (target: ReturnType<typeof app>, headers: Record<string, string> = {}) =>
    target.request('/v1/abuse-rules/pack', { headers: { authorization: 'Bearer me', ...headers } });

  test('200 with the pack, its ETag and a private cache of a minute', async () => {
    const res = await get(app(source));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: string; rules: unknown[] };
    expect(res.headers.get('etag')).toBe(`"${body.version}"`);
    expect(res.headers.get('cache-control')).toBe('private, max-age=60');
    expect(body.rules).toHaveLength(1);
  });

  test('304 with no body for a matching If-None-Match, 200 for a stale one', async () => {
    const target = app(source);
    const etag = (await get(target)).headers.get('etag')!;
    const same = await get(target, { 'if-none-match': etag });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe('');
    expect(same.headers.get('etag')).toBe(etag);
    expect((await get(target, { 'if-none-match': '"stale"' })).status).toBe(200);
  });

  test('401 without a member; 503 while the source is not wired', async () => {
    expect((await app(source).request('/v1/abuse-rules/pack')).status).toBe(401);
    expect((await get(app())).status).toBe(503);
  });
});
