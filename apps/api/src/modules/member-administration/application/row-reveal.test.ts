import { describe, expect, test } from 'bun:test';
import type { RowRevealInput, RowRevealStore } from './member-360-ports';
import { createRowReveals } from './row-reveal';

// The row-level reveal's use case (MOD-05-API-03a) over a fake store: the answer names the row
// and exactly the fields asked for, and the window comes from the store.

const context = { actorKind: 'admin' as const, adminId: crypto.randomUUID() };
const memberId = crypto.randomUUID();
const deviceId = crypto.randomUUID();
const consentId = crypto.randomUUID();
const now = new Date('2026-12-12T10:00:00.000Z');

const storeOf = (outcome: Awaited<ReturnType<RowRevealStore['reveal']>>) => {
  const seen: RowRevealInput[] = [];
  const store: RowRevealStore = {
    reveal: (input) => {
      seen.push(input);
      return Promise.resolve(outcome);
    },
  };
  return { store, seen };
};

describe('createRowReveals', () => {
  test("a device's last_ip, with the row and the window", async () => {
    const { store, seen } = storeOf({ ok: true, values: { last_ip: '203.0.113.7' }, seconds: 300 });
    const result = await createRowReveals({ store, now: () => now }).reveal({
      context,
      memberId,
      request: { target: { device_id: deviceId }, fields: ['last_ip'] },
    });
    expect(result).toEqual({
      ok: true,
      value: {
        member_id: memberId,
        fields: { last_ip: '203.0.113.7' },
        target: { device_id: deviceId },
        reveal_until: '2026-12-12T10:05:00.000Z',
      },
    });
    expect(seen).toHaveLength(1);
  });

  test("a consent record's fields; one the row lacks is null", async () => {
    const { store } = storeOf({ ok: true, values: { ip: '198.51.100.4' }, seconds: 60 });
    const result = await createRowReveals({ store, now: () => now }).reveal({
      context,
      memberId,
      request: { target: { consent_id: consentId }, fields: ['ip', 'user_agent'] },
    });
    expect(result.ok && result.value.fields).toEqual({ ip: '198.51.100.4', user_agent: null });
    expect(result.ok && result.value.reveal_until).toBe('2026-12-12T10:01:00.000Z');
  });

  test('a row that is not the member’s, or a member out of scope, is not_found', async () => {
    const { store } = storeOf({ ok: false, code: 'not_found' });
    expect(
      await createRowReveals({ store }).reveal({
        context,
        memberId,
        request: { target: { device_id: deviceId }, fields: ['last_ip'] },
      }),
    ).toEqual({ ok: false, code: 'not_found' });
  });
});
