import {
  adminCityCreateRoute,
  adminCityGetRoute,
  adminCityListRoute,
  adminCityPatchRoute,
  adminCountryCreateRoute,
  adminCountryGetRoute,
  adminCountryListRoute,
  adminCountryPatchRoute,
  adminJobListRoute,
  adminJobRetryRoute,
  adminJobRunRoute,
  adminJobRunsRoute,
  adminRateLimitGetRoute,
  adminRateLimitListRoute,
  adminRateLimitPatchRoute,
  adminVendorGetRoute,
  adminVendorListRoute,
  adminVendorPatchRoute,
  adminVendorRotateRoute,
  adminWebhookHealthRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import { BadCursorError } from '../domain/config-admin';
import { cityWarnings, secretKeyPath } from '../domain/platform-admin';
import type { Refusal } from '../infrastructure/admin-sql';
import {
  QueueUnavailableError,
  type Etagged,
  type PlatformAdminRepository,
} from '../infrastructure/platform-admin-repository';
import { requestApproval, type ApprovalRequester } from './approval-request';

// The platform admin routes (MOD-02-API-06; plan §4.1, rules 15–17, 23; GAP-MOD02-24 to
// GAP-MOD02-29, TRX-136): `/security/rate-limits`, `/config/markets/{countries,cities}`,
// `/config/vendors`, `/config/webhooks/health` and `/jobs`. Every change to a rate limit, a vendor
// or a market is an approval request (202); jobs are run and retried by the worker on a request
// row (202). The languages of `/config/markets` follow MOD-02-API-07 (GAP-MOD02-30).

export interface PlatformAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  repository?: PlatformAdminRepository;
  approvals?: ApprovalRequester;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredRepository: PlatformAdminRepository = {
  listRateLimits: down,
  getRateLimit: down,
  listCountries: down,
  getCountry: down,
  listCities: down,
  getCity: down,
  listVendors: down,
  getVendor: down,
  webhookHealth: down,
  listJobs: down,
  jobRuns: down,
  getRun: down,
  requestRun: down,
};
const unwiredApprovals: ApprovalRequester = { request: down };

const refuse = (refusal: Omit<Refusal, 'ok'>): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};
const fieldRefusal = (path: string, message: string) =>
  refuse({ code: 'validation', details: { errors: [{ path, code: 'invalid_format', message }] } });

/** A cursor that does not belong to the list is a field error; a missing queue is a 503. */
const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BadCursorError) return fieldRefusal('cursor', error.message);
    if (error instanceof QueueUnavailableError) {
      return refuse({
        code: 'dependency_unavailable',
        details: { detail: 'The job queue cannot be read yet.' },
      });
    }
    throw error;
  }
};

/** The row for an `If-Match` change: 404 when gone, 412 when changed since it was read. */
const fresh = (c: Context<AppEnv>, found: Etagged | null): Etagged => {
  if (!found) return refuse({ code: 'not_found' });
  if (found.etag !== expectedVersion(c)) {
    return refuse({
      code: 'precondition_failed',
      details: { detail: 'The resource changed since it was read.' },
    });
  }
  return found;
};

const shown = (c: Context<AppEnv>, found: Etagged | null) => {
  if (!found) return refuse({ code: 'not_found' });
  setETag(c, found.etag);
  return c.json(found.row as never, 200);
};

export const mountPlatformAdminRoutes = (router: Router, deps: PlatformAdminDeps): Router => {
  const { guards } = deps;
  const repository = deps.repository ?? unwiredRepository;
  const approvals = deps.approvals ?? unwiredApprovals;
  const write = idempotent(deps.idempotency);
  const ask = (
    c: Context<AppEnv>,
    input: { action: string; targetId: string | null; change: unknown },
    body: { reason: string; approver_id?: string | undefined },
  ) => requestApproval(c, approvals, input, body);

  // ---- Rate limits ---------------------------------------------------------------------------
  const rateLimits = guards.requireAdmin('security.rate_limits');
  router.on('GET', ['/security/rate-limits', '/security/rate-limits/:key'], rateLimits);
  router.on('PATCH', '/security/rate-limits/:key', rateLimits, requireIfMatch(), write);

  router.openapi(adminRateLimitListRoute, async (c) =>
    c.json((await guarded(() => repository.listRateLimits(c.req.valid('query')))) as never, 200),
  );
  router.openapi(adminRateLimitGetRoute, async (c) =>
    shown(c, await repository.getRateLimit(c.req.valid('param').key)),
  );
  router.openapi(adminRateLimitPatchRoute, async (c) => {
    const { key } = c.req.valid('param');
    const { reason, approver_id, ...change } = c.req.valid('json');
    fresh(c, await repository.getRateLimit(key));
    const accepted = await ask(
      c,
      { action: 'security.rate_limit.update', targetId: key, change },
      { reason, approver_id },
    );
    return c.json(accepted, 202);
  });

  // ---- Markets -------------------------------------------------------------------------------
  const markets = guards.requireAdmin('config.markets');
  router.on(
    'GET',
    [
      '/config/markets/countries',
      '/config/markets/countries/:iso2',
      '/config/markets/cities',
      '/config/markets/cities/:id',
    ],
    markets,
  );
  router.on('POST', ['/config/markets/countries', '/config/markets/cities'], markets, write);
  router.on(
    'PATCH',
    ['/config/markets/countries/:iso2', '/config/markets/cities/:id'],
    markets,
    requireIfMatch(),
    write,
  );

  router.openapi(adminCountryListRoute, async (c) =>
    c.json((await guarded(() => repository.listCountries(c.req.valid('query')))) as never, 200),
  );
  router.openapi(adminCountryGetRoute, async (c) =>
    shown(c, await repository.getCountry(c.req.valid('param').iso2)),
  );
  router.openapi(adminCountryCreateRoute, async (c) => {
    const { reason, approver_id, ...change } = c.req.valid('json');
    if (await repository.getCountry(change.iso2)) {
      return refuse({ code: 'duplicate', details: { detail: 'a country has this ISO code' } });
    }
    const accepted = await ask(
      c,
      { action: 'config.market.country.create', targetId: change.iso2, change },
      { reason, approver_id },
    );
    return c.json(accepted, 202);
  });
  router.openapi(adminCountryPatchRoute, async (c) => {
    const { iso2 } = c.req.valid('param');
    const { reason, approver_id, ...change } = c.req.valid('json');
    fresh(c, await repository.getCountry(iso2));
    const accepted = await ask(
      c,
      { action: 'config.market.country.update', targetId: iso2, change },
      { reason, approver_id },
    );
    return c.json(accepted, 202);
  });

  router.openapi(adminCityListRoute, async (c) =>
    c.json((await guarded(() => repository.listCities(c.req.valid('query')))) as never, 200),
  );
  router.openapi(adminCityGetRoute, async (c) =>
    shown(c, await repository.getCity(c.req.valid('param').id)),
  );
  router.openapi(adminCityCreateRoute, async (c) => {
    const { reason, approver_id, ...change } = c.req.valid('json');
    const country = await repository.getCountry(change.country);
    if (!country) return fieldRefusal('country', 'No country has this ISO code');
    // GAP-MOD02-28: the id is taken when the approved request runs.
    const accepted = await ask(
      c,
      { action: 'config.market.city.create', targetId: null, change },
      { reason, approver_id },
    );
    const warnings = cityWarnings(change.market_status, country.row as never);
    return c.json({ ...accepted, warnings }, 202);
  });
  router.openapi(adminCityPatchRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { reason, approver_id, ...change } = c.req.valid('json');
    const { row: city } = fresh(c, await repository.getCity(id));
    const accepted = await ask(
      c,
      { action: 'config.market.city.update', targetId: String(id), change },
      { reason, approver_id },
    );
    // Rule 23: only a move into `live` or `beta` warns.
    const moving =
      change.market_status !== undefined && change.market_status !== city.market_status;
    const country = moving ? await repository.getCountry(city.country as string) : null;
    const warnings = moving
      ? cityWarnings(change.market_status, (country?.row ?? null) as never)
      : [];
    return c.json({ ...accepted, warnings }, 202);
  });

  // ---- Vendors -------------------------------------------------------------------------------
  const vendors = guards.requireAdmin('config.vendors');
  router.on('GET', ['/config/vendors', '/config/vendors/:vendor'], vendors);
  router.on('PATCH', '/config/vendors/:vendor', vendors, requireIfMatch(), write);
  router.on('POST', '/config/vendors/:vendor/rotate-secret', vendors, write);

  router.openapi(adminVendorListRoute, async (c) =>
    c.json((await guarded(() => repository.listVendors(c.req.valid('query')))) as never, 200),
  );
  router.openapi(adminVendorGetRoute, async (c) =>
    shown(c, await repository.getVendor(c.req.valid('param').vendor)),
  );
  router.openapi(adminVendorPatchRoute, async (c) => {
    const { vendor } = c.req.valid('param');
    const { reason, approver_id, ...change } = c.req.valid('json');
    fresh(c, await repository.getVendor(vendor));
    const path = change.settings ? secretKeyPath(change.settings) : null;
    if (path) return fieldRefusal(path, 'Secrets never go in settings; they live in the vault');
    const accepted = await ask(
      c,
      { action: 'config.vendor.update', targetId: vendor, change },
      { reason, approver_id },
    );
    return c.json(accepted, 202);
  });
  router.openapi(adminVendorRotateRoute, async (c) => {
    const { vendor } = c.req.valid('param');
    const { reason, approver_id } = c.req.valid('json');
    if (!(await repository.getVendor(vendor))) return refuse({ code: 'not_found' });
    const accepted = await ask(
      c,
      { action: 'config.vendor.rotate', targetId: vendor, change: {} },
      { reason, approver_id },
    );
    return c.json(accepted, 202);
  });

  // ---- Webhook health ------------------------------------------------------------------------
  router.on('GET', '/config/webhooks/health', guards.requireAdmin('network.read'));
  router.openapi(adminWebhookHealthRoute, async (c) => {
    const providers = await repository.webhookHealth();
    return c.json({ window_hours: 24, providers } as never, 200);
  });

  // ---- Jobs ----------------------------------------------------------------------------------
  router.on('GET', ['/jobs', '/jobs/:name/runs'], guards.requireAdmin('jobs.read'));
  router.on(
    'POST',
    ['/jobs/:name/run', '/jobs/runs/:id/retry'],
    guards.requireAdmin('jobs.run'),
    write,
  );

  router.openapi(adminJobListRoute, async (c) =>
    c.json((await guarded(() => repository.listJobs(c.req.valid('query')))) as never, 200),
  );
  router.openapi(adminJobRunsRoute, async (c) => {
    const runs = await guarded(() =>
      repository.jobRuns(c.req.valid('param').name, c.req.valid('query')),
    );
    if (!runs) return refuse({ code: 'not_found' });
    return c.json(runs as never, 200);
  });
  router.openapi(adminJobRunRoute, async (c) => {
    const { name } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'jobs.run', reason });
    const result = await repository.requestRun(context, { name, kind: 'run', sourceJobId: null });
    if (!result.ok) return refuse(result);
    return c.json(result.value as never, 202);
  });
  router.openapi(adminJobRetryRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const failed = await guarded(() => repository.getRun(id));
    if (!failed) return refuse({ code: 'not_found' });
    if (failed.state !== 'failed') {
      return refuse({ code: 'illegal_state', details: { detail: 'only a failed run is retried' } });
    }
    const context = auditContextFrom(c, { permissionKey: 'jobs.run', reason });
    const result = await repository.requestRun(context, {
      name: failed.name,
      kind: 'retry',
      sourceJobId: id,
    });
    if (!result.ok) return refuse(result);
    return c.json(result.value as never, 202);
  });

  return router;
};
