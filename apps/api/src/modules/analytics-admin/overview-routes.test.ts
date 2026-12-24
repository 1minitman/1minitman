import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { figure, mountOverviewRoutes, OVERVIEW_PERMISSIONS, type OverviewPorts } from './index';

// MOD-18-API-03 (P-0970): the overview route over stub guards (the figures are
// overview.integration.test.ts's): open to any one of the tiles' permissions, refused without all
// of them; 503 without its sources; rule 12's suppression of a member figure.

const held = new Set<string>();
const guards: AdminGuards = {
  requireAdmin: (permission) =>
    createMiddleware<AppEnv>(async (c, next) => {
      if (!held.has(permission)) return problemResponse(c, 'permission');
      c.set('admin', { adminId: 'a', sessionId: 's' });
      await next();
    }),
  requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const empty: OverviewPorts = {
  reader: (fn) => fn({ execute: () => Promise.resolve([]) } as never),
  scopesOf: () => Promise.resolve([]),
  queues: {
    badges: () => Promise.resolve({ open: 0, overdue: 0 }),
    reports: () => Promise.resolve({ open: 0, overdue: 0 }),
    escalations: () => Promise.resolve({ open: 0, overdue: 0 }),
  },
  approvalsWaiting: () => Promise.resolve(0),
  today: () => '2026-12-24',
};

const appWith = (overview?: OverviewPorts) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const admin = createRouter().basePath('/admin/v1') as Router;
  mountOverviewRoutes(admin, { guards, ...(overview ? { overview } : {}) });
  app.route('/', admin);
  return app as unknown as Router;
};

const PATH = '/admin/v1/overview?from=2026-12-01&to=2026-12-07';

describe('the A33 overview route', () => {
  test('any one of the tiles’ permissions opens it; none is 403', async () => {
    held.clear();
    expect((await appWith(empty).request(PATH)).status).toBe(403);
    for (const permission of OVERVIEW_PERMISSIONS) {
      held.clear();
      held.add(permission);
      expect({ permission, status: (await appWith(empty).request(PATH)).status }).toEqual({
        permission,
        status: 200,
      });
    }
  });

  test('an admin holding a permission in no scope sees no tile (rule 13)', async () => {
    held.add('analytics.read');
    const body = (await (await appWith(empty).request(PATH)).json()) as { tiles: unknown[] };
    expect(body.tiles).toEqual([]);
  });

  test('without its sources: 503', async () => {
    held.add('analytics.read');
    expect((await appWith().request(PATH)).status).toBe(503);
  });

  test('rule 12: a member figure 1–9 leaves suppressed; zero and 10 show; events always show', () => {
    expect(figure(0, true)).toEqual({ value: 0, suppressed: false });
    expect(figure(9, true)).toEqual({ value: null, suppressed: true });
    expect(figure(10, true)).toEqual({ value: 10, suppressed: false });
    expect(figure(3, false)).toEqual({ value: 3, suppressed: false });
  });
});
