import { createTestNotifications } from '../../modules/notifications';
import * as Sentry from '@sentry/bun';
import { createApp, type AppDeps } from '../../app';
import { createCheckReadiness } from '../../modules/system';
import { denyAllAuth } from '../auth';
import { createMemoryIdempotencyStore } from '../idempotency';
import { createLogger } from '../logger';
import { createMemoryRateLimiter, createPolicyStore, staticPolicySource } from '../rate-limit';
import { createInMemoryRealtime } from '../realtime';
import { createMemoryWebhookStore, createWebhookIntake, pendingRowWebhookQueue } from '../webhooks';

// Test support for MOD-00-API-09: an app in memory with the observability under test, and a
// Sentry transport that keeps envelopes in memory (no test ever reaches a hosted service).

type Probe = Parameters<typeof createCheckReadiness>[0]['database'];

const okProbe = (name: 'database' | 'redis' | 'migrations'): Probe => ({
  name,
  ping: () => Promise.resolve(),
});

/** In-memory app dependencies for tests; override what a test needs. */
export const testAppDeps = (
  observability?: AppDeps['observability'],
  database: Probe = okProbe('database'),
): AppDeps => {
  const logger = createLogger('error');
  return {
    env: {
      APP_ENV: 'local',
      APP_VERSION: 'test',
      CORS_ALLOWED_ORIGINS: [],
      ORIGIN_SHARED_SECRET: '',
    },
    logger,
    checkReadiness: createCheckReadiness({
      database,
      redis: okProbe('redis'),
      migrations: okProbe('migrations'),
    }),
    surfaces: {
      rateLimits: {
        policies: createPolicyStore(staticPolicySource([])),
        limiter: createMemoryRateLimiter(),
      },
      auth: denyAllAuth(),
      idempotency: createMemoryIdempotencyStore(),
      realtime: createInMemoryRealtime(logger),
      webhooks: createWebhookIntake({
        store: createMemoryWebhookStore(),
        queue: pendingRowWebhookQueue,
        logger,
      }),
      notifications: createTestNotifications().notifications,
      adminAccess: { readMe: () => Promise.resolve(null) },
    },
    ...(observability ? { observability } : {}),
  };
};

export const buildTestApp = (observability: AppDeps['observability'], database?: Probe) =>
  createApp(testAppDeps(observability, database));

/** A DSN that cannot resolve; the transport below replaces the network anyway. */
export const FAKE_DSN = 'https://publickey@sentry.example.invalid/1';

/** Collects every envelope Sentry would send; `items()` gives the parsed JSON lines. */
export const memoryTransport = () => {
  const envelopes: string[] = [];
  const transport: NonNullable<Sentry.BunOptions['transport']> = (options) =>
    Sentry.createTransport(options, (request) => {
      envelopes.push(
        typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body),
      );
      return Promise.resolve({ statusCode: 200 });
    });
  const items = () =>
    envelopes
      .flatMap((envelope) => envelope.split('\n'))
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { transport, envelopes, items, raw: () => envelopes.join('\n') };
};

interface StreamedSpan {
  name: string;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  is_segment?: boolean;
  attributes: Record<string, { value: unknown } | undefined>;
}

/** The spans of every span envelope item sent so far. */
export const sentSpans = (items: Record<string, unknown>[]): StreamedSpan[] =>
  items
    .filter((item) => Array.isArray(item.items) && item.version === 2)
    .flatMap((item) => item.items as StreamedSpan[]);
