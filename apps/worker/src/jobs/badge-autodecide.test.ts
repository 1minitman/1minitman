import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import { recordingLogger } from '../platform/test-support';
import { createBadgeAutodecide } from './badge-autodecide';

// GAP-MOD06-18 (P-0960): the job wires each automatic approval to the worker's entitlement signal,
// `ent:{user_id}` cleared then `entitlements.changed` published, and closes its Redis connection
// when the run ends. The run itself is a stand-in here; its database half is the integration test.
describe('badge.autodecide tells approved members (P-0960)', () => {
  const memberId = crypto.randomUUID();
  const redis = () => {
    const calls: string[] = [];
    return {
      calls,
      client: {
        del: (key: string) => {
          calls.push(`del ${key}`);
          return Promise.resolve(1);
        },
        publish: (channel: string, message: string) => {
          calls.push(`publish ${channel} ${(JSON.parse(message) as { type: string }).type}`);
          return Promise.resolve(1);
        },
        close: () => {
          calls.push('close');
        },
      },
    };
  };
  const outcome = { off: false, evaluated: 1, approved: 1, failed: 0 };

  test('an approval clears the cache, then publishes, and the connection closes', async () => {
    const r = redis();
    const job = createBadgeAutodecide({
      redis: () => r.client,
      run: async (_database, options) => {
        await options.notify?.(memberId);
        return outcome;
      },
    });
    await job.handle({}, { database: {} as Database, logger: recordingLogger() });
    expect(r.calls[0]).toBe(`del ent:${memberId}`);
    expect(r.calls[1]).toStartWith('publish ');
    expect(r.calls[1]).toEndWith(' entitlements.changed');
    expect(r.calls.at(-1)).toBe('close');
    expect(r.calls).toHaveLength(3);
  });

  test('without Redis (local only) the run goes on and nobody is told', async () => {
    let notified = false;
    const job = createBadgeAutodecide({
      redis: () => null,
      run: async (_database, options) => {
        await options.notify?.(memberId);
        notified = true;
        return outcome;
      },
    });
    const logger = recordingLogger();
    await job.handle({}, { database: {} as Database, logger });
    expect(notified).toBe(true);
    expect(logger.lines.at(-1)).toMatchObject({ message: 'badge auto-decision run' });
  });

  test('the connection closes when the run fails', async () => {
    const r = redis();
    const job = createBadgeAutodecide({
      redis: () => r.client,
      run: () => Promise.reject(new Error('database down')),
    });
    await expect(
      job.handle({}, { database: {} as Database, logger: recordingLogger() }),
    ).rejects.toThrow('database down');
    expect(r.calls).toEqual(['close']);
  });
});
