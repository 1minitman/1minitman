import { describe, expect, test } from 'bun:test';
import { z } from '@hono/zod-openapi';
import { PROBLEM_TYPE_PREFIX } from '@1minitman/contracts';
import { problemResponses } from '@1minitman/contracts/routes';
import { type ContractRoute, expectContract } from './contract-response.test-support';

// The helper's own cases (P-0603, #596 review): each way a response can break its contract throws,
// and a response that keeps it passes.

const fakeRoute: ContractRoute = {
  method: 'get',
  path: '/fake/{id}',
  responses: {
    ...problemResponses('not_found'),
    200: {
      description: 'The thing.',
      content: { 'application/json': { schema: z.object({ id: z.string() }) } },
    },
    204: { description: 'Nothing.' },
  },
};

const json = (status: number, body: unknown, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
const problem = (status: number, code: string) =>
  json(
    status,
    {
      type: `${PROBLEM_TYPE_PREFIX}${code}`,
      title: 'x',
      status,
      instance: '/fake/1',
      request_id: '00000000-0000-7000-8000-000000000001',
      reason: code,
    },
    'application/problem+json',
  );

describe('expectContract (P-0603)', () => {
  test('a response that keeps the contract passes and answers its body', async () => {
    expect(await expectContract(fakeRoute, json(200, { id: 'a' }), 200)).toEqual({ id: 'a' });
    expect(await expectContract(fakeRoute, new Response(null, { status: 204 }), 204)).toBeNull();
    expect(await expectContract(fakeRoute, problem(404, 'not_found'), 404)).toMatchObject({
      status: 404,
    });
  });

  test('a status other than the one the case means to reach throws', async () => {
    await expect(expectContract(fakeRoute, json(200, { id: 'a' }), 201)).rejects.toThrow();
  });

  test('a status the route does not declare throws', async () => {
    // Empty, so only the declared check can refuse it.
    await expect(
      expectContract(fakeRoute, new Response(null, { status: 418 }), 418),
    ).rejects.toThrow();
  });

  test('a body that fails the declared schema throws', async () => {
    await expect(expectContract(fakeRoute, json(200, { id: 7 }), 200)).rejects.toThrow();
  });

  test('a problem code the route does not declare for that status throws', async () => {
    await expect(expectContract(fakeRoute, problem(404, 'gone'), 404)).rejects.toThrow();
  });

  test('a body on a status declared without content throws', async () => {
    await expect(expectContract(fakeRoute, json(204, { id: 'a' }), 204)).rejects.toThrow();
  });
});
