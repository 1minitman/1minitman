import type { z } from '@hono/zod-openapi';
import {
  userChannel,
  type SocketEventContext,
  type SocketEventDefinition,
} from '../../../platform/realtime';
import { messagingSocketEvents, type MessagingSocketDeps } from '../application/socket-events';

// Registers the chat's client-to-server events on the member WebSocket gateway (MOD-08-API-10,
// P-0454; plan §4.2). Frames for a member go to `ch:user:{user_id}` (Q1: no conversation channel).

export interface SocketRegistrar {
  register<S extends z.ZodType>(definition: SocketEventDefinition<S>): void;
}

export const registerMessagingSocketEvents = (
  gateway: SocketRegistrar,
  deps: MessagingSocketDeps,
): void => {
  for (const event of Object.values(messagingSocketEvents(deps))) {
    gateway.register({
      type: event.type,
      schema: event.schema,
      ...('rateLimitPolicy' in event ? { rateLimitPolicy: event.rateLimitPolicy } : {}),
      handle: (context: SocketEventContext, data: unknown) =>
        (event.handle as (c: unknown, d: unknown) => Promise<void>)(
          {
            principal: context.principal,
            reply: context.reply,
            publishToUser: (
              userId: string,
              frame: { type: string; data: Record<string, unknown> },
            ) => context.publish(userChannel(userId), frame as never),
          },
          data,
        ),
    });
  }
};
