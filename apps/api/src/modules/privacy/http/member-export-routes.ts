import {
  myExportDownloadLinkRoute,
  myExportRequestRoute,
  myExportRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type AccountStatus, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { MemberExports } from '../application/member-exports';

// `POST /v1/me/export`, `GET /v1/me/export` and `POST /v1/me/export/download-link`
// (MOD-16-API-03; plan rule 11; TRX-005; TRX-411; coordinator rulings of 16 Dec 2026, Q1). Every
// account state but deleted may export: a suspended or banned member's limited session keeps the
// data export (TRX-005). Both POSTs are M+ (re-auth within 5 minutes); the request takes an
// `Idempotency-Key`, the download link does not (coordinator ruling, 16 Dec 2026).
// Nothing here logs an answer: the link is a bearer credential for the member's archive.

/** Every account status but `deleted` (TRX-005; the list MOD-03's account routes use). */
export const EXPORT_MEMBER_STATUSES: readonly AccountStatus[] = [
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
];

/** `rate_limit_policies` key of the export request (plan §3.1: 1 per 86,400 s, account). */
export const EXPORT_RATE_POLICY = 'export.user';

export interface MemberExportRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  idempotency: IdempotencyStore;
  /** Absent: the three routes answer 503 after their guards. */
  exports?: MemberExports;
}

export const mountMemberExportRoutes = (router: Router, deps: MemberExportRoutesDeps): Router => {
  const need = () => {
    if (!deps.exports) throw new ProblemError('dependency_unavailable');
    return deps.exports;
  };
  const member = deps.guards.requireMember({ allow: EXPORT_MEMBER_STATUSES });
  const recent = deps.guards.requireRecentAuth();
  const write = idempotent(deps.idempotency);

  // The key runs before the limiter, so a replay of an accepted request answers the stored 202
  // instead of spending the day's one request again.
  router.on(
    'POST',
    '/me/export',
    member,
    recent,
    write,
    rateLimit(deps.rateLimits, EXPORT_RATE_POLICY),
  );
  router.on('GET', '/me/export', member);
  // No `Idempotency-Key` (coordinator ruling, 16 Dec 2026): the route mints a short-lived bearer
  // link and changes no state beyond the set-once `downloaded_at`, so each call gives a fresh link
  // and none is ever written to the replay store in Redis.
  router.on('POST', '/me/export/download-link', member, recent);

  router.openapi(myExportRequestRoute, async (c) =>
    c.json(await need().request(currentMember(c).memberId), 202),
  );

  router.openapi(myExportRoute, async (c) =>
    c.json(await need().latest(currentMember(c).memberId), 200),
  );

  router.openapi(myExportDownloadLinkRoute, async (c) => {
    const link = await need().downloadLink(currentMember(c).memberId);
    // A signed link: never stored by a cache.
    c.header('Cache-Control', 'no-store');
    return c.json(link, 200);
  });

  return router;
};
