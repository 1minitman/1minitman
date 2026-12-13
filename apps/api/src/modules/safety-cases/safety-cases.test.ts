import { CASE_DECISIONS } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import { createQueueRegistry, QueueRegistryError } from '../review-queue';
import {
  caseVisible,
  isSafetyCaseKind,
  registerSafetyQueues,
  routeDecision,
  SAFETY_CASE_KINDS,
  unavailableRestrictions,
} from './index';

// A14 cases without a database (MOD-09-API-06, P-0487; rules 15, 18–21; TRX-279).

const ME = '00000000-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';
const target = (over: Partial<Parameters<typeof caseVisible>[1]> = {}) => ({
  kind: 'report',
  status: 'queued',
  country: 'NG',
  claimedBy: null,
  ...over,
});

describe('the A14 queues', () => {
  test('one queue per A14 case kind under cases.claim; registering twice fails at start-up', () => {
    const registry = createQueueRegistry();
    registerSafetyQueues(registry);
    expect(registry.all().map((q) => q.key)).toEqual([...SAFETY_CASE_KINDS].sort());
    for (const kind of SAFETY_CASE_KINDS) {
      expect(registry.byCaseKind(kind)?.permission).toBe('cases.claim');
    }
    expect(() => registerSafetyQueues(registry)).toThrow(QueueRegistryError);
  });

  test('restriction_review, appeals and the media kinds are not A14 cases (GAP-MOD09-44)', () => {
    for (const kind of ['restriction_review', 'appeal', 'media_review', 'badge_review']) {
      expect(isSafetyCaseKind(kind)).toBe(false);
    }
  });
});

describe('rule 15: who sees a case', () => {
  test('global sees every A14 case, never another kind', () => {
    const global = [{ kind: 'global' as const, value: null }];
    expect(caseVisible(global, target({ claimedBy: OTHER, status: 'claimed' }), ME)).toBe(true);
    expect(caseVisible(global, target({ kind: 'media_review' }), ME)).toBe(false);
  });

  test('a country scope sees only that country', () => {
    const ng = [{ kind: 'country' as const, value: 'NG' }];
    expect(caseVisible(ng, target(), ME)).toBe(true);
    expect(caseVisible(ng, target({ country: 'GH' }), ME)).toBe(false);
    expect(caseVisible(ng, target({ country: null }), ME)).toBe(false);
  });

  test("a queue scope sees its queue's unclaimed cases and its own claims, not another's", () => {
    const reports = [{ kind: 'queue' as const, value: 'report' }];
    expect(caseVisible(reports, target(), ME)).toBe(true);
    expect(caseVisible(reports, target({ claimedBy: ME, status: 'claimed' }), ME)).toBe(true);
    expect(caseVisible(reports, target({ claimedBy: OTHER, status: 'claimed' }), ME)).toBe(false);
    expect(caseVisible(reports, target({ kind: 'safety_escalation' }), ME)).toBe(false);
  });

  test('own sees only the caller’s claims; city and no scope see nothing', () => {
    const own = [{ kind: 'own' as const, value: null }];
    expect(caseVisible(own, target({ claimedBy: ME }), ME)).toBe(true);
    expect(caseVisible(own, target(), ME)).toBe(false);
    expect(caseVisible([{ kind: 'city', value: 'Lagos' }], target(), ME)).toBe(false);
    expect(caseVisible([], target(), ME)).toBe(false);
  });
});

describe('decisions', () => {
  test('dismiss closes here, escalate requeues, sanctions go to MOD-05, the rest are refused', () => {
    expect(routeDecision('dismiss')).toEqual({ kind: 'close', action: 'dismiss' });
    expect(routeDecision('escalate')).toEqual({ kind: 'escalate' });
    for (const action of ['warn', 'restrict', 'suspend', 'ban'] as const) {
      expect(routeDecision(action)).toEqual({ kind: 'sanction', action });
    }
    for (const decision of [
      'hide_content',
      'remove_content',
      'approve_group',
      'remove_group',
      'refund',
    ] as const) {
      expect(routeDecision(decision)).toEqual({ kind: 'not_allowed' });
    }
    // Every contract decision has a route.
    for (const decision of CASE_DECISIONS) expect(routeDecision(decision)).toBeDefined();
  });

  test('GAP-MOD09-40: without MOD-05 a sanction is 503 dependency_unavailable, never faked', async () => {
    const refused = await unavailableRestrictions
      .apply({} as never, {} as never, {
        caseId: ME,
        memberId: OTHER,
        action: 'ban',
        reasonCode: 'minor',
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProblemError);
    expect((refused as ProblemError).code).toBe('dependency_unavailable');
  });
});
