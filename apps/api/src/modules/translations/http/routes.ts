import { APP_LOCALES, I18N_KEY_PATTERN } from '@1minitman/contracts';
import {
  adminI18nListRoute,
  adminI18nPendingRoute,
  adminI18nPublishRoute,
  adminI18nReviewRoute,
  adminI18nSaveRoute,
  memberI18nCatalogueRoute,
  publicI18nCatalogueRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { cacheFor } from '../../../platform/http/cache';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { StringPosition, StringRow, Translations } from '../application/translations';
import { matchesIfNoneMatch } from '../domain/catalogue';

// Translations over HTTP (MOD-02-API-08, TRX-129): A25 on /admin/v1 under `i18n.manage`, and the
// published catalogue on /v1 and /public/v1 for anyone.

const PERMISSION = 'i18n.manage';

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));

/** Without wiring, every route refuses with 503 (the documents still list the operations). */
export const unwiredTranslations: Translations = {
  list: down,
  pending: down,
  save: down,
  review: down,
  publish: down,
  importBundle: down,
  catalogue: down,
  versions: down,
};

export const stringItem = (row: StringRow) => ({
  key: row.key,
  locale: row.locale,
  value: row.value,
  description: row.description,
  is_icu: row.isIcu,
  status: row.status,
  max_length: row.maxLength,
  updated_by: row.updatedBy,
  updated_at: row.updatedAt.toISOString(),
  reviewed_by: row.reviewedBy,
  reviewed_at: row.reviewedAt ? row.reviewedAt.toISOString() : null,
});

/**
 * The list's cursor: the last row's key and locale, base64url JSON. The rows are ordered by
 * their primary key, which the shared keyset helper (one uuid or bigint id) cannot express.
 */
export const encodeStringCursor = (position: StringPosition): string =>
  Buffer.from(JSON.stringify({ k: position.key, l: position.locale })).toString('base64url');

export const decodeStringCursor = (cursor: string): StringPosition => {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (value && typeof value === 'object') {
      const { k, l } = value as { k?: unknown; l?: unknown };
      if (
        typeof k === 'string' &&
        I18N_KEY_PATTERN.test(k) &&
        (APP_LOCALES as readonly unknown[]).includes(l)
      ) {
        return { key: k, locale: l as StringPosition['locale'] };
      }
    }
  } catch {
    // Falls through to the refusal below.
  }
  throw new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Unknown cursor' }],
  });
};

export const mountTranslationAdminRoutes = (
  router: Router,
  deps: { guards: AdminGuards; translations: Translations; idempotency: IdempotencyStore },
): Router => {
  const { translations } = deps;
  const manage = deps.guards.requireAdmin(PERMISSION);
  const write = [manage, idempotent(deps.idempotency)] as const;
  const authority = (c: Context<AppEnv>, reason: string) =>
    auditContextFrom(c, { permissionKey: PERMISSION, reason });

  router.on('GET', '/i18n', manage);
  router.openapi(adminI18nListRoute, async (c) => {
    const { limit, cursor, key, key_prefix, locale, status, missing } = c.req.valid('query');
    const rows = await translations.list(
      {
        ...(key ? { key } : {}),
        ...(key_prefix ? { keyPrefix: key_prefix } : {}),
        ...(locale ? { locale } : {}),
        ...(status ? { status } : {}),
        ...(missing ? { missing } : {}),
      },
      limit + 1,
      cursor ? decodeStringCursor(cursor) : undefined,
    );
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const hasMore = rows.length > limit && last !== undefined;
    return c.json(
      {
        items: items.map(stringItem),
        next_cursor: hasMore ? encodeStringCursor(last) : null,
        prev_cursor: null,
        has_more: hasMore,
      },
      200,
    );
  });

  // P-1273 (TRX-1047): what a publish would change per locale, so the console can offer the first
  // publish after an import (nothing is `reviewed` then).
  router.on('GET', '/i18n/pending', manage);
  router.openapi(adminI18nPendingRoute, async (c) => c.json(await translations.pending(), 200));

  router.on('PUT', '/i18n/:key/:locale', ...write);
  router.openapi(adminI18nSaveRoute, async (c) => {
    const { key, locale } = c.req.valid('param');
    const body = c.req.valid('json');
    const row = await translations.save(authority(c, body.reason), currentAdmin(c).adminId, {
      key,
      locale,
      value: body.value,
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.max_length !== undefined ? { maxLength: body.max_length } : {}),
      ...(body.is_icu !== undefined ? { isIcu: body.is_icu } : {}),
    });
    return c.json(stringItem(row), 200);
  });

  router.on('POST', '/i18n/:key/:locale/review', ...write);
  router.openapi(adminI18nReviewRoute, async (c) => {
    const { key, locale } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const row = await translations.review(
      authority(c, reason),
      currentAdmin(c).adminId,
      key,
      locale,
    );
    return c.json(stringItem(row), 200);
  });

  router.on('POST', '/i18n/publish', ...write);
  router.openapi(adminI18nPublishRoute, async (c) => {
    const { locale, reason, allow_mass_drop } = c.req.valid('json');
    const result = await translations.publish(
      authority(c, reason),
      currentAdmin(c).adminId,
      locale,
      { allowMassDrop: allow_mass_drop === true },
    );
    return c.json(
      {
        locale,
        version: result.version,
        strings_count: result.stringsCount,
        changed: result.changed,
        sha256: result.sha256,
        published_at: result.publishedAt.toISOString(),
      },
      200,
    );
  });

  return router;
};

/**
 * Edge and browser caches keep a catalogue for a minute and then ask again with the tag, which
 * costs a 304. Rule 3's 60 s budget holds with the API's own 15 s cache in front of it.
 */
const CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=60';

/** `GET /i18n/{locale}` on the member or public surface. */
export const mountCatalogueRoute = (
  router: Router,
  surface: 'member' | 'public',
  translations: Translations,
): Router => {
  const route = surface === 'member' ? memberI18nCatalogueRoute : publicI18nCatalogueRoute;
  router.openapi(route, async (c) => {
    const catalogue = await translations.catalogue(c.req.valid('param').locale);
    c.header('ETag', catalogue.etag);
    cacheFor(c, CACHE_CONTROL);
    c.header('Vary', 'Accept-Encoding');
    if (matchesIfNoneMatch(c.req.header('if-none-match'), catalogue.etag)) {
      return c.body(null, 304);
    }
    return c.body(catalogue.body, 200, { 'Content-Type': 'application/json; charset=utf-8' });
  });
  return router;
};
