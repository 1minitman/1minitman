import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import { createQueueRegistry, QueueRegistryError } from '../review-queue';
import {
  appealVisible,
  createSafetyAppeals,
  registerAppealQueue,
  unavailableLift,
  type AppealStore,
} from './index';

// A16 appeals without a database (MOD-09-API-08, P-0494; rules 15, 24, 25; TRX-284).

const ME = '00000000-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';

describe('A16 appeals', () => {
  test('the appeal queue registers once under appeals.decide', () => {
    const registry = createQueueRegistry();
    registerAppealQueue(registry);
    expect(registry.byCaseKind('appeal')?.permission).toBe('appeals.decide');
    expect(() => registerAppealQueue(registry)).toThrow(QueueRegistryError);
  });

  test('who sees an appeal: global, its country, the queue’s unclaimed and own; nothing else', () => {
    const open = { country: 'NG', claimedBy: null };
    const theirs = { country: 'NG', claimedBy: OTHER };
    expect(appealVisible([{ kind: 'global', value: null }], theirs, ME)).toBe(true);
    expect(appealVisible([{ kind: 'country', value: 'NG' }], open, ME)).toBe(true);
    expect(appealVisible([{ kind: 'country', value: 'GH' }], open, ME)).toBe(false);
    const queue = [{ kind: 'queue' as const, value: 'appeal' }];
    expect(appealVisible(queue, open, ME)).toBe(true);
    expect(appealVisible(queue, { country: 'NG', claimedBy: ME }, ME)).toBe(true);
    expect(appealVisible(queue, theirs, ME)).toBe(false);
    expect(appealVisible([{ kind: 'queue', value: 'report' }], open, ME)).toBe(false);
    expect(
      appealVisible([{ kind: 'own', value: null }], { country: 'NG', claimedBy: ME }, ME),
    ).toBe(true);
    expect(appealVisible([{ kind: 'city', value: 'Lagos' }], open, ME)).toBe(false);
    expect(appealVisible([], open, ME)).toBe(false);
  });

  test('GAP-MOD09-56: without MOD-05 a lift is 503 dependency_unavailable, never faked', async () => {
    const refused = await unavailableLift
      .lift({} as never, {} as never, {
        appealId: ME,
        caseId: null,
        memberId: OTHER,
        restrictionId: ME,
        kind: 'restricted',
        reversesActionId: null,
        reason: 'overturned',
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProblemError);
    expect((refused as ProblemError).code).toBe('dependency_unavailable');
  });

  test('the service reads its config per call and hands it to the store', async () => {
    const seen: unknown[] = [];
    const store: AppealStore = {
      list: (_a, _q, sla) => (seen.push(['list', sla]), Promise.resolve({ items: [] } as never)),
      detail: (_a, _id, sla) => (seen.push(['detail', sla]), Promise.resolve({} as never)),
      claim: (_a, _id, sla, timeout) => (
        seen.push(['claim', sla, timeout]),
        Promise.resolve({} as never)
      ),
      decide: (_a, _id, _input, sla) => (
        seen.push(['decide', sla]),
        Promise.resolve({ kind: 'decided', appeal: {} as never })
      ),
      evidence: (_a, _id, sla, idle) => (
        seen.push(['evidence', sla, idle]),
        Promise.resolve({} as never)
      ),
    };
    const appeals = createSafetyAppeals({
      store,
      config: {
        slaHours: () => Promise.resolve(48),
        claimTimeoutMinutes: () => Promise.resolve(30),
        viewerIdleMinutes: () => Promise.resolve(10),
      },
    });
    const actor = { context: {} as never, adminId: ME, scopes: [] };
    await appeals.list(actor, {} as never);
    await appeals.detail(actor, ME);
    await appeals.claim(actor, ME);
    await appeals.decide(actor, ME, {} as never);
    await appeals.evidence(actor, ME);
    expect(seen).toEqual([
      ['list', 48],
      ['detail', 48],
      ['claim', 48, 30],
      ['decide', 48],
      ['evidence', 48, 10],
    ]);
  });
});
