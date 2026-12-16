import { describe, expect, test } from 'bun:test';
import {
  ADMIN_SESSION_SCHEME,
  BUILD_STATUS_EXTENSION,
  PROBLEM_CODES_EXTENSION,
} from '@1minitman/contracts/routes';
import { OPENAPI_DEFAULT_VERSION, openApiDocuments } from '../cli/openapi-documents';

// P-0615 (TRX-400): the admin guard fails closed with 503 `dependency_unavailable` when it cannot
// read the session or a pipeline check (platform/auth/admin.test.ts proves the path), so every
// built operation behind the admin session declares that answer. One shared list carries it
// (`ADMIN_SESSION_PROBLEMS`); this test keeps an operation from leaving it out.

type Operation = Record<string, unknown> & {
  security?: Record<string, unknown>[];
  responses?: Record<string, Record<string, unknown>>;
};

describe('every guarded admin operation declares the guard’s 503 (P-0615)', () => {
  test('503 dependency_unavailable on each built operation behind the admin session', () => {
    const admin = openApiDocuments(OPENAPI_DEFAULT_VERSION).surfaces.admin as {
      paths?: Record<string, Record<string, Operation>>;
    };
    const guarded: string[] = [];
    const missing: string[] = [];
    for (const [path, item] of Object.entries(admin.paths ?? {})) {
      for (const [method, op] of Object.entries(item)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
        if (op[BUILD_STATUS_EXTENSION] === 'not-built') continue;
        if (!(op.security ?? []).some((scheme) => ADMIN_SESSION_SCHEME in scheme)) continue;
        const where = `${method.toUpperCase()} ${path}`;
        guarded.push(where);
        const codes = op.responses?.['503']?.[PROBLEM_CODES_EXTENSION] as string[] | undefined;
        if (!codes?.includes('dependency_unavailable')) missing.push(where);
      }
    }
    expect(guarded.length).toBeGreaterThan(200);
    expect(missing).toEqual([]);
  });
});
