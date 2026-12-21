import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SAFETY_ROUTES,
  BUILD_STATUS_EXTENSION,
  PROBLEM_CODES_EXTENSION,
} from '@1minitman/contracts/routes';
import { sql } from 'drizzle-orm';

// MOD-09 API gate (P-0637, TRX-421), plan §8.2 "permission, scope, step-up and approval tests green
// for every admin route": every built MOD-09 admin route against the permission catalogue
// (`admin_permissions`, read as the admin login). The guard pipeline enforces each flag the same
// way for every route (admin-access pipeline.test.ts: steps 3, 4 and 6; the approval engine's
// tests); this proves each route carries the permission whose flags it answers to, and declares the
// answers those flags give:
// - a catalogued permission, and 403 `permission` (step 3);
// - a route on one row (a path parameter) declares 404 `not_found`: out of scope is not found
//   (rule 15, step 4);
// - a permission that needs a step-up declares 403 `reauth_required` (step 6);
// - a write under a permission that needs a second admin declares 202 (rule 20, MOD-01 rule 33).

const url = process.env.ADMIN_DATABASE_URL;

type Route = Record<string, unknown> & {
  method: string;
  path: string;
  responses: Record<string, Record<string, unknown>>;
};

const codesOf = (route: Route): Set<string> =>
  new Set(
    Object.values(route.responses).flatMap(
      (response) => (response[PROBLEM_CODES_EXTENSION] as string[] | undefined) ?? [],
    ),
  );

describe.skipIf(!url)(
  'MOD-09 API gate: every admin route against the permission catalogue (P-0637)',
  () => {
    let database: Database;
    let catalogue: Map<string, { reauth: boolean; approval: boolean }>;

    beforeAll(async () => {
      database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
      const rows = await database.db.execute<{
        key: string;
        requires_reauth: boolean;
        requires_approval: boolean;
      }>(sql`SELECT key, requires_reauth, requires_approval FROM admin_permissions`);
      catalogue = new Map(
        rows.map((r) => [r.key, { reauth: r.requires_reauth, approval: r.requires_approval }]),
      );
    });
    afterAll(async () => {
      await database.close();
    });

    test('every MOD-09 admin route: a catalogued permission, 403, 404 on one row, reauth_required for a step-up permission, 202 for an approval write', () => {
      const routes = (ADMIN_SAFETY_ROUTES as readonly Route[]).filter(
        (r) => r[BUILD_STATUS_EXTENSION] !== 'not-built',
      );
      expect(routes.length).toBeGreaterThan(30);
      const problems: string[] = [];
      for (const route of routes) {
        const where = `${route.method.toUpperCase()} ${route.path}`;
        const permission = route[ADMIN_PERMISSION_EXTENSION] as string | undefined;
        const flags = permission ? catalogue.get(permission) : undefined;
        if (!permission || !flags) {
          problems.push(`${where}: permission ${String(permission)} is not catalogued`);
          continue;
        }
        const codes = codesOf(route);
        if (!codes.has('permission')) problems.push(`${where}: no 403 permission`);
        if (route.path.includes('{') && !codes.has('not_found')) {
          problems.push(`${where}: one row, but no 404 not_found`);
        }
        if (flags.reauth && !codes.has('reauth_required')) {
          problems.push(`${where}: ${permission} needs a step-up, but no 403 reauth_required`);
        }
        if (flags.approval && route.method !== 'get' && !('202' in route.responses)) {
          problems.push(`${where}: ${permission} needs a second admin, but no 202`);
        }
      }
      expect(problems).toEqual([]);
    });
  },
);
