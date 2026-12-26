import { describe, expect, test } from 'bun:test';
import {
  createEntitlementSignal,
  entitlementChannel,
  ENTITLEMENTS_CHANGED_EVENT,
  ENTITLEMENTS_CHANGED_FRAME,
  ENTITLEMENT_SIGNAL_TIMEOUT_MS,
} from './signal';

// The after-commit signal (MOD-10-API-02, P-0507): the member's cached record goes first, then one
// data-free frame on that member's channel alone; a failure is reported, never thrown.
const recording = (fail?: 'del' | 'publish', hang?: 'del' | 'publish') => {
  const calls: string[] = [];
  return {
    calls,
    redis: {
      del: (key: string) => {
        calls.push(`del ${key}`);
        if (hang === 'del') return new Promise<number>(() => {});
        return fail === 'del' ? Promise.reject(new Error('down')) : Promise.resolve(1);
      },
      publish: (channel: string, message: string) => {
        calls.push(`publish ${channel} ${message}`);
        if (hang === 'publish') return new Promise<number>(() => {});
        return fail === 'publish' ? Promise.reject(new Error('down')) : Promise.resolve(1);
      },
    },
  };
};

describe('entitlement signal', () => {
  test('clears ent:{id} first, then publishes the empty frame on ch:user:{id} only', async () => {
    const r = recording();
    await createEntitlementSignal({ redis: r.redis }).changed('m1');
    expect(r.calls).toEqual([
      'del ent:m1',
      'publish ch:user:m1 {"type":"entitlements.changed","data":{}}',
    ]);
  });

  test('the frame names no role, plan or member', () => {
    expect(JSON.parse(ENTITLEMENTS_CHANGED_FRAME)).toEqual({
      type: ENTITLEMENTS_CHANGED_EVENT,
      data: {},
    });
    expect(ENTITLEMENTS_CHANGED_EVENT).toBe('entitlements.changed');
    expect(entitlementChannel('m2')).toBe('ch:user:m2');
  });

  test('a failed clear is reported and nothing is published (no refetch of a stale record)', async () => {
    const r = recording('del');
    const errors: string[] = [];
    await createEntitlementSignal({
      redis: r.redis,
      onError: (id, error) => errors.push(`${id} ${(error as Error).message}`),
    }).changed('m3');
    expect(r.calls).toEqual(['del ent:m3']);
    expect(errors).toEqual(['m3 down']);
  });

  test('a failed publish is reported, never thrown', async () => {
    const r = recording('publish');
    const errors: string[] = [];
    await createEntitlementSignal({ redis: r.redis, onError: (id) => errors.push(id) }).changed(
      'm4',
    );
    expect(errors).toEqual(['m4']);
    // Without a reporter the failure is still swallowed.
    await createEntitlementSignal({ redis: recording('publish').redis }).changed('m4');
  });

  test('a hung Redis times out', async () => {
    const errors: string[] = [];
    await createEntitlementSignal({
      redis: recording(undefined, 'publish').redis,
      timeoutMs: 5,
      onError: (_id, error) => errors.push((error as Error).message),
    }).changed('m5');
    expect(errors).toEqual(['entitlements.changed publish timed out after 5 ms']);
    expect(ENTITLEMENT_SIGNAL_TIMEOUT_MS).toBe(1_000);
  });

  test('a getter timeout is read on each signal (P-1006, TRX-782)', async () => {
    const errors: string[] = [];
    let ms = 5;
    const signal = createEntitlementSignal({
      redis: recording(undefined, 'publish').redis,
      timeoutMs: () => ms,
      onError: (_id, error) => errors.push((error as Error).message),
    });
    await signal.changed('m6');
    ms = 7;
    await signal.changed('m6');
    expect(errors).toEqual([
      'entitlements.changed publish timed out after 5 ms',
      'entitlements.changed publish timed out after 7 ms',
    ]);
  });
});
