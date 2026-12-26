import { redirectEventsRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import { problemResponse } from '../../../platform/http/problem';
import type { Router } from '../../../platform/http/router';
import type { Logger } from '../../../platform/logger';
import { redirectBatchHash, verifyRedirectBatch } from '../domain/signature';
import type { RedirectCountStore } from '../infrastructure/redirect-count-store';

// `POST /public/v1/redirect-events` (MOD-15-API-10, P-0852; TRX-626, TRX-639; GAP-MOD15-13).
// Server to server from the website edge, so none of the public form pipeline applies (no Origin,
// cookie, form token or per-visitor limit): the signature is the gate. It is checked over the raw
// bytes before the openapi validators parse anything; Hono keeps the bytes for them. The log line
// names the number of rows only: never an address, an agent or a cookie (MOD-15 rule 21).

/** The 401 detail: says nothing of which check failed. */
const UNSIGNED = 'The request is not signed by the edge';

export interface RedirectEventsRoutesDeps {
  /** REDIRECT_EVENTS_SECRET; empty or absent: 503 before the body is read. */
  secret?: string;
  /** Absent (documents, tests of other surfaces): 503. */
  store?: RedirectCountStore;
  logger?: Logger;
  /** Unix seconds; the clock in tests. */
  nowSeconds?: () => number;
}

export const mountRedirectEventsRoutes = (router: Router, deps: RedirectEventsRoutesDeps) => {
  const now = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  router.on('POST', '/redirect-events', async (c, next) => {
    if (!deps.secret || !deps.store) return problemResponse(c, 'dependency_unavailable');
    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const ok = verifyRedirectBatch({
      secret: deps.secret,
      timestamp: c.req.header('x-edge-timestamp'),
      signature: c.req.header('x-edge-signature'),
      rawBody,
      nowSeconds: now(),
    });
    // One neutral answer whichever check failed (missing, malformed, stale or wrong).
    if (!ok) return problemResponse(c, 'unauthenticated', { detail: UNSIGNED });
    await next();
  });
  router.openapi(redirectEventsRoute, async (c) => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    const { rows } = c.req.valid('json');
    // P-1038 (L4): the signed material again (Hono keeps the bytes read above), so a replay of
    // this batch inside the window is answered as the first was and counted once.
    const batchHash = redirectBatchHash(
      c.req.header('x-edge-timestamp') ?? '',
      new Uint8Array(await c.req.arrayBuffer()),
    );
    const written = await deps.store.record(rows, { batchHash });
    if (written === 'invalid') {
      throw new ProblemError('validation', {
        errors: [
          {
            path: 'rows',
            code: 'out_of_range',
            message: 'Each day must be a UTC day from two days ago to today',
          },
        ],
      });
    }
    if (written === 'duplicate') {
      // The same success as the first time: the edge has nothing to do differently.
      deps.logger?.info('redirect batch already counted', { rows: 0 });
    } else {
      deps.logger?.info('redirect counts recorded', { rows: written });
    }
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  });
  return router;
};
