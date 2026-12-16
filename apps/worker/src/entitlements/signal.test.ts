import { describe, expect, test } from 'bun:test';
import { recordingLogger } from '../platform/test-support';
import { createWorkerEntitlementSignal, entitlementsChanged } from './signal';

// The worker's entitlement signal (P-0507): the shared signal, with a failure logged as a warning
// that names no member.
const redis = (fail = false) => {
  const calls: string[] = [];
  return {
    calls,
    del: (key: string) => (calls.push(`del ${key}`), Promise.resolve(1)),
    publish: (channel: string, message: string) => {
      calls.push(`publish ${channel} ${message}`);
      return fail ? Promise.reject(new Error('redis down')) : Promise.resolve(1);
    },
  };
};

describe('worker entitlement signal', () => {
  test('clears the record and publishes the empty frame on the member channel', async () => {
    const r = redis();
    const logger = recordingLogger();
    await entitlementsChanged(r, logger, 'm1');
    expect(r.calls).toEqual([
      'del ent:m1',
      'publish ch:user:m1 {"type":"entitlements.changed","data":{}}',
    ]);
    expect(logger.lines).toEqual([]);
  });

  test('a failure is a warning without the member id, and the job goes on', async () => {
    const logger = recordingLogger();
    await createWorkerEntitlementSignal(redis(true), logger).changed('m2');
    expect(logger.lines).toEqual([
      { level: 'warn', message: 'entitlement signal failed', fields: { error: 'Error' } },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain('m2');
  });
});
