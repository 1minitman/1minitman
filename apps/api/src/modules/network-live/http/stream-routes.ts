import {
  NetworkLiveSampleSchema,
  type AdminNetworkStreamQuery,
  type NetworkLiveSample,
} from '@1minitman/contracts';
import { adminNetworkStreamRoute } from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { AdminGuards } from '../../../platform/auth/admin';
import type { AppEnv } from '../../../platform/http/context';
import { problemResponse } from '../../../platform/http/problem';
import type { Router } from '../../../platform/http/router';
import type { Logger } from '../../../platform/logger';
import { NETWORK_SAMPLES_CHANNEL } from '../../../platform/realtime/channels';
import type { Relay, RelayListener } from '../../../platform/realtime/relay';
import { ADMIN_STREAM_HEARTBEAT_MS } from '../../../platform/realtime/sse-hub';
import { matchesLiveFilters } from '../domain/live';

// `GET /admin/v1/network/stream` (MOD-17-API-03b, P-0845; TRX-619; plan §4.1, §4.2, rules 10 and
// 11): `network.read`; one SSE stream per Live tab, on the relay channel of every instance, filtered
// here per stream. Joining the channel is what tells the publishers someone watches. A Redis
// failure at the start is a 503 (the view shows it is paused), never an empty stream.

const READ = 'network.read';

/** **Recommendation** (as the admin hub): samples waiting for one slow tab; past it they are dropped. */
export const NETWORK_STREAM_MAX_QUEUED = 100;

export interface NetworkStreamDeps {
  relay: Pick<Relay, 'join' | 'leave'>;
  logger: Logger;
  heartbeatMs?: number;
  maxQueued?: number;
}

export interface NetworkStream {
  stream(c: Context<AppEnv>, filters: AdminNetworkStreamQuery): Promise<Response>;
  /** Streams on this instance (for tests and metrics). */
  streamCount(): number;
  /** Ends every stream on this instance (shutdown). */
  close(): void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const createNetworkStream = ({
  relay,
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
    async stream(c, filters) {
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
        if (queued >= maxQueued) return;
        queued += 1;
        const send = write;
        chain = chain
          .then(() => send(sample))
          .catch(() => end?.())
          .finally(() => {
            queued -= 1;
          });
      };

      try {
        await relay.join(NETWORK_SAMPLES_CHANNEL, listener);
      } catch (error) {
        await relay.leave(NETWORK_SAMPLES_CHANNEL, listener);
        logger.error('network stream could not subscribe', { error: message(error) });
        return problemResponse(c, 'dependency_unavailable');
      }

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
          stream.write(': ping\n\n').catch(() => end?.());
        }, heartbeatMs);
        try {
          await ended;
        } finally {
          clearInterval(heartbeat);
          write = undefined;
          open -= 1;
          enders.delete(finish);
          await relay.leave(NETWORK_SAMPLES_CHANNEL, listener);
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
    return deps.live.stream(c, c.req.valid('query')) as never;
  });
  return router;
};
