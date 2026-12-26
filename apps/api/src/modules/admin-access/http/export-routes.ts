import {
  adminExportDownloadLinkRoute,
  adminExportListRoute,
  adminExportRoute,
} from '@1minitman/contracts/routes';
import { createMiddleware } from 'hono/factory';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import type { AppEnv } from '../../../platform/http/context';
import { problemResponse } from '../../../platform/http/problem';
import type { Router } from '../../../platform/http/router';
import type { ExportRow, Exports } from '../application/exports';
import { callerFrom } from './sign-in-routes';

// Console exports (GAP-MOD01-05 (d), rule 40, TRX-118): the caller's own files.

const isoOrNull = (date: Date | null) => (date ? date.toISOString() : null);

/** The `AdminExport` body, also the answer of `POST /audit/exports`. */
export const exportItem = (row: ExportRow) => ({
  id: row.id,
  module: row.module,
  kind: row.kind,
  format: row.format,
  status: row.status,
  filters: row.filters,
  created_at: row.createdAt.toISOString(),
  expires_at: isoOrNull(row.expiresAt),
  row_count: row.rowCount,
  bytes: row.bytes,
  error: row.error,
  download_count: row.downloadCount,
  downloaded_at: isoOrNull(row.downloadedAt),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const mountExportRoutes = (
  router: Router,
  deps: { guards: AdminGuards; exports: Exports },
): Router => {
  const { exports } = deps;
  const session = deps.guards.requireAdminSession();

  router.on('GET', adminExportListRoute.path, session);
  router.openapi(adminExportListRoute, async (c) => {
    const page = await exports.list(currentAdmin(c).adminId, c.req.valid('query'));
    return c.json({ ...page, items: page.items.map(exportItem) }, 200);
  });

  router.on('GET', '/exports/:id', session);
  router.openapi(adminExportRoute, async (c) => {
    const row = await exports.get(currentAdmin(c).adminId, c.req.valid('param').id);
    return c.json(exportItem(row), 200);
  });

  // The permission is the export's own (`permission_key`): the session first, then the caller's
  // own export is looked up, then the full pipeline runs for its key (step-up included). Another
  // admin's export, or none, answers `not_found` before any permission is named.
  // P-1043 (TRX-819): `scoped`, so a country-scoped holder passes the guard and `downloadLink`
  // matches the export against the caller's scopes (404 outside them, as for no export). No
  // `Idempotency-Key`, as for the PII reveal: a replay store would keep the signed URL.
  const exportPermission = createMiddleware<AppEnv>(async (c, next) => {
    const id = c.req.param('id') ?? '';
    // A malformed id is left to the route's own validation.
    if (!UUID.test(id)) return next();
    const key = await exports.permissionOf(currentAdmin(c).adminId, id);
    if (!key) return problemResponse(c, 'not_found');
    return deps.guards.requireAdmin(key, { scoped: true })(c, next);
  });
  router.on('POST', '/exports/:id/download-link', session, exportPermission);
  router.openapi(adminExportDownloadLinkRoute, async (c) => {
    const admin = currentAdmin(c);
    const link = await exports.downloadLink(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      c.req.valid('param').id,
    );
    // P-1043 (TRX-819): the signed URL is never kept by a cache, as the PII reveal's answer.
    c.header('Cache-Control', 'no-store');
    return c.json({ url: link.url, expires_at: link.expiresAt.toISOString() }, 200);
  });

  return router;
};
