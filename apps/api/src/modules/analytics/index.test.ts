import type { Database } from '@1minitman/db';
import { expect, test } from 'bun:test';
import { createLogger } from '../../platform/logger';
import { createAnalyticsModule } from './index';

// The wiring of `main.ts`: while `analytics.batch_max_events` is not set the module answers 503
// before it touches the database or Redis (GAP-MOD18-18); a given limit is used instead.
const notSet = { get: () => Promise.resolve(null) };
const untouched = new Proxy(
  {},
  {
    get: () => {
      throw new Error('touched');
    },
  },
);

test('the module answers 503 while no batch maximum is set', async () => {
  const { ingest } = createAnalyticsModule({
    database: untouched as Database,
    redis: untouched as never,
    logger: createLogger('error'),
    remoteConfig: notSet,
  });
  const member = {
    memberId: '01936f8e-0000-7000-8000-000000000001',
    sessionId: '01936f8e-0000-7000-8000-000000000002',
    clientKind: 'app' as const,
  };
  const event = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'd8.view',
    occurred_at: '2026-12-10T11:00:00.000Z',
  };
  await expect(ingest.ingest(member, [event])).rejects.toMatchObject({
    code: 'dependency_unavailable',
  });
});

test('a given limit replaces the default', async () => {
  const { ingest } = createAnalyticsModule({
    database: untouched as Database,
    redis: untouched as never,
    logger: createLogger('error'),
    remoteConfig: notSet,
    limit: { max: () => Promise.resolve(0) },
  });
  const member = {
    memberId: '01936f8e-0000-7000-8000-000000000001',
    sessionId: '01936f8e-0000-7000-8000-000000000002',
    clientKind: 'app' as const,
  };
  const event = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'd8.view',
    occurred_at: '2026-12-10T11:00:00.000Z',
  };
  await expect(ingest.ingest(member, [event])).rejects.toMatchObject({ code: 'validation' });
});

test('with a limit, the batch runs in the member transaction on the given database', async () => {
  const { ingest } = createAnalyticsModule({
    database: untouched as Database,
    redis: untouched as never,
    logger: createLogger('error'),
    remoteConfig: notSet,
    limit: { max: () => Promise.resolve(10) },
  });
  const member = {
    memberId: '01936f8e-0000-7000-8000-000000000001',
    sessionId: '01936f8e-0000-7000-8000-000000000002',
    clientKind: 'app' as const,
  };
  const event = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'd8.view',
    occurred_at: '2026-12-10T11:00:00.000Z',
  };
  await expect(ingest.ingest(member, [event])).rejects.toThrow('touched');
});
