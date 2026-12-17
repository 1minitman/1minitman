import { expect } from 'bun:test';
import { PROBLEM_TYPE_PREFIX } from '@1minitman/contracts';
import { PROBLEM_CODES_EXTENSION } from '@1minitman/contracts/routes';
import { type DeriveContext, deriveResponses } from '../platform/http/derive-responses';
import type { ZodType } from 'zod';

// A response against its operation's contract (MOD-19-QA-followup-route-coverage-1, P-0603;
// TRX-388): the status is one the route declares, and the body parses against that status's
// declared schema. For a problem, its code is one the route declares for that status. The first
// piece of the per-route response check of GAP-MOD19-11.

interface Declared {
  content?: Record<string, { schema?: unknown }>;
  [PROBLEM_CODES_EXTENSION]?: string[];
}
/** A route definition as the contracts package builds it (`createRoute`). */
export interface ContractRoute {
  method: string;
  path: string;
  responses: Record<string | number, unknown>;
}

/**
 * Asserts `res` against `route` and answers the parsed body (null for a response with no body).
 * `expected` is the status the case means to reach.
 */
export const expectContract = async (
  authored: ContractRoute,
  res: Response,
  expected: number,
  ctx: DeriveContext = {},
): Promise<unknown> => {
  // Judged against what the router registers: the route plus the platform's answers (P-0630).
  const route = deriveResponses(authored, ctx);
  const where = `${route.method.toUpperCase()} ${route.path}`;
  expect({ where, status: res.status }).toEqual({ where, status: expected });
  const declared = route.responses[res.status] as Declared | undefined;
  expect({ where, status: res.status, declared: declared !== undefined }).toEqual({
    where,
    status: res.status,
    declared: true,
  });
  const entries = Object.entries(declared?.content ?? {});
  if (entries.length === 0) {
    expect({ where, body: await res.text() }).toEqual({ where, body: '' });
    return null;
  }
  const [, { schema }] = entries[0]!;
  const body: unknown = await res.json();
  const parsed = (schema as ZodType).safeParse(body);
  expect({ where, status: res.status, issues: parsed.success ? [] : parsed.error.issues }).toEqual({
    where,
    status: res.status,
    issues: [],
  });
  const codes = declared?.[PROBLEM_CODES_EXTENSION];
  if (codes) {
    const type = (body as { type?: string }).type ?? '';
    const code = type.startsWith(PROBLEM_TYPE_PREFIX)
      ? type.slice(PROBLEM_TYPE_PREFIX.length)
      : type;
    expect({ where, status: res.status, codes, code: codes.includes(code) ? code : null }).toEqual({
      where,
      status: res.status,
      codes,
      code,
    });
  }
  return body;
};
