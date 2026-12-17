import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { mountAgeCheckSubmitRoutes, type AgeCheckSubmitter } from './index';

// `POST /v1/me/age-check` (MOD-09-API-05, P-0502) without a database: sign-in first, 503 without
// the service, the body checked against the contract, the service's answer and refusals as they are.
// The SQL side is proven in member-age-check.integration.test.ts and change-set-0178.test.ts.

const MEMBER = '0190a000-0000-7000-8000-000000000502';
const MEDIA = '0190a000-0000-7000-8000-000000000503';

const ports = (status: string): MemberAuthPorts => ({
  tokens: {
    verify: (token) =>
      Promise.resolve(
        token === 'good' ? { memberId: MEMBER, sessionId: 's', clientKind: 'app' as const } : null,
      ),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve(status as never) },
});

const app = (submitter?: AgeCheckSubmitter, status = 'active') => {
  const root = createRouter();
  root.use('*', requestContext(createLogger('error')));
  root.onError(errorHandler);
  root.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountAgeCheckSubmitRoutes(v1, {
    guards: createMemberGuards(ports(status)),
    ...(submitter ? { submitter } : {}),
  });
  root.route('/', v1);
  return root;
};

const post = (root: ReturnType<typeof app>, body: unknown, token = 'good') =>
  root.request('/v1/me/age-check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

describe('POST /v1/me/age-check', () => {
  test('sign-in first; a suspended member is refused; then 503 without the service', async () => {
    expect([
      (await post(app(), { media_id: MEDIA }, 'bad')).status,
      (await post(app(undefined, 'suspended'), { media_id: MEDIA })).status,
      (await post(app(), { media_id: MEDIA })).status,
    ]).toEqual([401, 403, 503]);
  });

  test("the member's media id goes to the service; its answer is the 200 body", async () => {
    const calls: [string, string][] = [];
    const submitter: AgeCheckSubmitter = {
      submit: (memberId, mediaId) => {
        calls.push([memberId, mediaId]);
        return Promise.resolve({
          status: 'open',
          due_at: '2026-12-28T00:00:00.000Z',
          submitted_at: '2026-12-14T00:00:00.000Z',
        });
      },
    };
    const res = await post(app(submitter), { media_id: MEDIA });
    expect({ status: res.status, body: await res.json(), calls }).toEqual({
      status: 200,
      body: {
        status: 'open',
        due_at: '2026-12-28T00:00:00.000Z',
        submitted_at: '2026-12-14T00:00:00.000Z',
      },
      calls: [[MEMBER, MEDIA]],
    });
  });

  test('a body that is not one media id is 422; a refusal keeps its problem', async () => {
    const refusing: AgeCheckSubmitter = {
      submit: () => Promise.reject(new ProblemError('already_requested')),
    };
    const refused = await post(app(refusing), { media_id: MEDIA });
    expect([
      (await post(app(refusing), { media_id: 'nope' })).status,
      (await post(app(refusing), { media_id: MEDIA, extra: 1 })).status,
      refused.status,
      ((await refused.json()) as { reason?: string }).reason,
    ]).toEqual([422, 422, 409, 'already_requested']);
  });
});
