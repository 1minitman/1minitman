import type { SampleRow } from '../../../platform/observability/request-metrics';
import { NETWORK_SAMPLES_CHANNEL } from '../../../platform/realtime/channels';
import type { Relay } from '../../../platform/realtime/relay';
import type { Logger } from '../../../platform/logger';
import { toLiveSample } from '../domain/live';
import { liveValue, type LiveNumber } from '../../../platform/settings';

// Publishes each sample for the Live view (MOD-17-API-03b, P-0845; TRX-619; plan §4.2: "sent only
// while a Live view is open"). Called from the request path, so it never waits and never throws:
// whether anyone watches is read from Redis at most once per `checkMs` in the background, a sample
// is published only while the last answer said yes, and a Redis failure only stops the stream (the
// answer becomes no, and a failed publish is dropped and logged at most once a minute). The
// samples still reach the database through the flusher whatever happens here.

/** **Recommendation** (coordinator, 22 Dec 2026): how often to ask Redis whether a stream is open. */
export const LIVE_WATCH_CHECK_MS = 1_000;
/** Its `remote_config` key (P-1003, migration 0287), read through the live settings. */
export const LIVE_WATCH_SETTINGS = {
  'network.live_watch_check_ms': { fallback: LIVE_WATCH_CHECK_MS, min: 250, max: 10_000 },
} as const;
const LOG_EVERY_MS = 60_000;

export interface LiveSamplePublisherDeps {
  relay: Pick<Relay, 'publish'>;
  /** How many instances hold the channel (Redis `PUBSUB NUMSUB`); rejects when Redis cannot answer. */
  watchers: () => Promise<number>;
  logger: Logger;
  /** A number or a getter (P-1003: `network.live_watch_check_ms`), read on each check. */
  checkMs?: LiveNumber;
  now?: () => number;
}

export interface LiveSamplePublisher {
  /** Offers one sample; returns at once. */
  offer(sample: SampleRow): void;
  /** For tests: the last answer to "is anyone watching". */
  watching(): boolean;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const createLiveSamplePublisher = ({
  relay,
  watchers,
  logger,
  checkMs = LIVE_WATCH_CHECK_MS,
  now = Date.now,
}: LiveSamplePublisherDeps): LiveSamplePublisher => {
  let watching = false;
  let checkedAt = Number.NEGATIVE_INFINITY;
  let checking = false;
  let loggedAt = Number.NEGATIVE_INFINITY;

  const warn = (what: string, error: unknown) => {
    if (now() - loggedAt < LOG_EVERY_MS) return;
    loggedAt = now();
    logger.warn(what, { error: message(error) });
  };

  const refresh = () => {
    if (checking || now() - checkedAt < liveValue(checkMs)) return;
    checking = true;
    checkedAt = now();
    watchers()
      .then((count) => {
        watching = count > 0;
      })
      .catch((error: unknown) => {
        watching = false;
        warn('network live: watchers unknown, stream paused', error);
      })
      .finally(() => {
        checking = false;
      });
  };

  return {
    offer(sample) {
      try {
        refresh();
        if (!watching) return;
        relay
          .publish(NETWORK_SAMPLES_CHANNEL, JSON.stringify(toLiveSample(sample)))
          .catch((error: unknown) => warn('network live: sample not published', error));
      } catch (error) {
        warn('network live: sample not published', error);
      }
    },
    watching: () => watching,
  };
};
