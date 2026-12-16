import {
  groupMessageDeleteRoute,
  groupMessageSendRoute,
  groupMessagesRoute,
  groupReactionDeleteRoute,
  groupReactionSetRoute,
  groupReadRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { requestLanguage } from '../../messaging';
import type { GroupsMessages } from '../application/groups-messages';

// D13 group messages (MOD-12-API-06, P-0561). Each path is held by its definer in 0158; a repeated
// post with the same `client_msg_id` answers the original (rule 13), a repeated delete or reaction
// removal changes nothing.

export interface GroupsMessagesRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  messages?: GroupsMessages;
}

const ID = '{[0-9a-fA-F-]{36}}';

export const mountGroupsMessagesRoutes = (
  router: Router,
  deps: GroupsMessagesRoutesDeps,
): Router => {
  const need = () => {
    if (!deps.messages) throw new ProblemError('dependency_unavailable');
    return deps.messages;
  };
  const member = deps.guards.requireMember();
  router.on(['GET', 'POST'], `/groups/:id${ID}/messages`, member);
  router.on('DELETE', `/groups/:id${ID}/messages/:messageId${ID}`, member);
  router.on(['PUT', 'DELETE'], `/groups/:id${ID}/messages/:messageId${ID}/reaction`, member);
  router.on('POST', `/groups/:id${ID}/read`, member);
  router.openapi(groupMessagesRoute, async (c) =>
    c.json(
      (await need().list(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('query').cursor,
      )) as never,
      200,
    ),
  );
  router.openapi(groupMessageSendRoute, async (c) =>
    c.json(
      (await need().send(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
        requestLanguage(c.req.header('accept-language')),
      )) as never,
      201,
    ),
  );
  router.openapi(groupMessageDeleteRoute, async (c) => {
    const { id, messageId } = c.req.valid('param');
    await need().remove(currentMember(c).memberId, id, messageId);
    return c.body(null, 204);
  });
  router.openapi(groupReactionSetRoute, async (c) => {
    const { id, messageId } = c.req.valid('param');
    return c.json(
      (await need().react(
        currentMember(c).memberId,
        id,
        messageId,
        c.req.valid('json').emoji,
      )) as never,
      200,
    );
  });
  router.openapi(groupReactionDeleteRoute, async (c) => {
    const { id, messageId } = c.req.valid('param');
    await need().unreact(currentMember(c).memberId, id, messageId);
    return c.body(null, 204);
  });
  router.openapi(groupReadRoute, async (c) =>
    c.json(
      (await need().read(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json').last_read_message_id,
      )) as never,
      200,
    ),
  );
  return router;
};
