import {
  dismissMemberAnnouncementRoute,
  listMemberAnnouncementsRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MemberAnnouncements } from '../infrastructure/member-announcements';

// `GET /v1/me/announcements`, `POST /v1/me/announcements/{id}/dismiss` (MOD-11-API-05c-b;
// D1 banner, D16 card; GAP-MOD11-46, -47).

export interface AnnouncementMemberDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): both routes refuse with 503. */
  announcements?: MemberAnnouncements;
}

const PATH = '/me/announcements';

export const mountAnnouncementMemberRoutes = (
  router: Router,
  deps: AnnouncementMemberDeps,
): Router => {
  const need = () => {
    if (!deps.announcements) throw new ProblemError('dependency_unavailable');
    return deps.announcements;
  };
  // The guard's default statuses (GAP-MOD03-73); a member who is not `active` reads none.
  const member = deps.guards.requireMember();

  router.on('GET', PATH, member);
  router.openapi(listMemberAnnouncementsRoute, async (c) => {
    const items = await need().list(currentMember(c).memberId, c.req.valid('query').placement);
    c.header('Cache-Control', 'no-store');
    return c.json({ items }, 200);
  });

  router.on('POST', `${PATH}/:id/dismiss`, member);
  router.openapi(dismissMemberAnnouncementRoute, async (c) => {
    const result = await need().dismiss(currentMember(c).memberId, c.req.valid('param').id);
    if (result === 'not_found') throw new ProblemError('not_found');
    if (result === 'not_dismissible') {
      throw new ProblemError('illegal_state', { cause: 'not_dismissible' });
    }
    return c.body(null, 204);
  });

  return router;
};
