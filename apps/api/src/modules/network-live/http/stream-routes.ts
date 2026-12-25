import {
  NetworkLiveSampleSchema,
  type AdminNetworkStreamQuery,
  type NetworkLiveSample,
} from '@1minitman/contracts';
import { adminNetworkStreamRoute } from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import type { AdminPrincipal } from '../../../platform/auth/principals';
import type { AppEnv } from '../../../platform/http/context';
import { problemResponse } from '../../../platform/http/problem';
import type { Router } from '../../../platform/http/router';
import type { Logger } from '../../../platform/logger';
import { adminChannel, NETWORK_SAMPLES_CHANNEL } from '../../../platform/realtime/channels';
import type { Relay, RelayListener } from '../../../platform/realtime/relay';
import {
  ADMIN_STREAM_HEARTBEAT_MS,
  type AdminChannelMessage,
  type AdminStreamFilter,
} from '../../../platform/realtime/sse-hub';
import { matchesLiveFilters } from '../domain/live';
import { liveValue, type LiveNumber } from '../../../platform/settings';

// `GET /admin/v1/network/stream` (MOD-17-API-03b, P-0845; TRX-619; plan §4.1, §4.2, rules 10 and
// 11): `network.read`; one SSE stream per Live tab, on the relay channel of every instance, filtered
// here per stream. Joining the channel is what tells the publishers someone watches. A Redis
// failure at the start is a 503 (the view shows it is paused), never an empty stream.

const READ = 'network.read';

/** **Recommendation** (as the admin hub): samples waiting for one slow tab; past it they are dropped. */
export const NETWORK_STREAM_MAX_QUEUED = 100;
/** Its `remote_config` key (P-1003, migration 0287), read through the live settings. */
export const NETWORK_STREAM_SETTINGS = {
  'network.stream_max_queued': { fallback: NETWORK_STREAM_MAX_QUEUED, min: 10, max: 1000 },
} as const;

export interface NetworkStreamDeps {
  relay: Pick<Relay, 'join' | 'leave'>;
  /**
   * MOD-01's admin stream filter (the hub's): whether this tab may still receive a `network.read`
   * event (a live session, an active account, the permission), asked on every heartbeat, and
   * whether a `session.revoked` on the admin's channel is this tab's (#831 review).
   */
  access: AdminStreamFilter;
  logger: Logger;
  heartbeatMs?: number;
  /** A number or a getter (P-1003: `network.stream_max_queued`), read on each sample. */
  maxQueued?: LiveNumber;
}

export interface NetworkStream {
  stream(
    c: Context<AppEnv>,
    principal: AdminPrincipal,
    filters: AdminNetworkStreamQuery,
  ): Promise<Response>;
  /** Streams on this instance (for tests and metrics). */
  streamCount(): number;
  /** Ends every stream on this instance (shutdown). */
  close(): void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const createNetworkStream = ({
  relay,
  access,
  logger,
  heartbeatMs = ADMIN_STREAM_HEARTBEAT_MS,
  maxQueued = NETWORK_STREAM_MAX_QUEUED,
}: NetworkStreamDeps): NetworkStream => {
  let open = 0;
  const enders = new Set<() => void>();

  return {
    streamCount: () => open,
    close() {
      for (const finish of [...enders]) finish();
    },
    async stream(c, principal, filters) {
      let queued = 0;
      let chain = Promise.resolve();
      let write: ((sample: NetworkLiveSample) => Promise<void>) | undefined;
      let end: (() => void) | undefined;
      const ended = new Promise<void>((resolve) => (end = resolve));
      const finish = () => end?.();

      const listener: RelayListener = (text) => {
        let sample: NetworkLiveSample;
        try {
          sample = NetworkLiveSampleSchema.parse(JSON.parse(text));
        } catch (error) {
          logger.error('network stream message malformed, dropped', { error: message(error) });
          return;
        }
        if (!matchesLiveFilters(sample, filters) || !write) return;
        // A sampled view: past the cap a slow tab misses samples rather than holding the rest.
        if (queued >= liveValue(maxQueued)) return;
        queued += 1;
        const send = write;
        chain = chain
          .then(() => send(sample))
          .catch(() => end?.())
          .finally(() => {
            queued -= 1;
          });
      };

      // The admin's own channel: a `session.revoked` for this tab's session ends the stream, as in
      // the admin hub (the filter decides whether it is this session's).
      const own = adminChannel(principal.adminId);
      const revoked: RelayListener = (text) => {
        let event: AdminChannelMessage;
        try {
          event = JSON.parse(text) as AdminChannelMessage;
        } catch {
          return;
        }
        if (!access.isLast?.(event)) return;
        access
          .canReceive(principal, event)
          .then((mine) => {
            if (mine) end?.();
          })
          .catch(() => end?.());
      };
      const subscriptions: [string, RelayListener][] = [
        [NETWORK_SAMPLES_CHANNEL, listener],
        [own, revoked],
      ];
      const leaveAll = () =>
        Promise.all(subscriptions.map(([channel, fn]) => relay.leave(channel, fn)));
      try {
        for (const [channel, fn] of subscriptions) await relay.join(channel, fn);
      } catch (error) {
        await leaveAll();
        logger.error('network stream could not subscribe', { error: message(error) });
        return problemResponse(c, 'dependency_unavailable');
      }

      /** Whether this tab may still receive the stream: asked on every heartbeat; fails closed. */
      const allowed = () =>
        access
          .canReceive(principal, {
            type: 'network.sample',
            data: null,
            permission: READ,
            at: new Date().toISOString(),
          })
          .catch(() => false);

      open += 1;
      enders.add(finish);
      // Bun closes a request idle for 10 s by default; the heartbeat replaces that timeout.
      const server: unknown = c.env;
      const timeout = (server as { timeout?: unknown } | undefined)?.timeout;
      if (typeof timeout === 'function') timeout.call(server, c.req.raw, 0);

      return streamSSE(c, async (stream) => {
        write = (sample) =>
          stream.writeSSE({
            event: 'network.sample',
            data: JSON.stringify({ type: 'network.sample', data: sample, at: sample.at }),
          });
        stream.onAbort(() => end?.());
        await stream.write(': open\n\n');
        const heartbeat = setInterval(() => {
          void allowed().then((ok) => {
            if (!ok) return end?.();
            stream.write(': ping\n\n').catch(() => end?.());
          });
        }, heartbeatMs);
        try {
          await ended;
        } finally {
          clearInterval(heartbeat);
          write = undefined;
          open -= 1;
          enders.delete(finish);
          await leaveAll();
        }
      });
    },
  };
};

export interface NetworkStreamRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the route answers 503 after its guard. */
  live?: NetworkStream;
}

export const mountNetworkStreamRoutes = (router: Router, deps: NetworkStreamRoutesDeps): Router => {
  router.on('GET', '/network/stream', deps.guards.requireAdmin(READ));
  router.openapi(adminNetworkStreamRoute, async (c) => {
    if (!deps.live) return problemResponse(c, 'dependency_unavailable') as never;
    return deps.live.stream(c, currentAdmin(c), c.req.valid('query')) as never;
  });
  return router;
};
