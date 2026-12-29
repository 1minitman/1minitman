import { CASE_DECISIONS } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import { MINOR_CATEGORY } from '../member-administration';
import { createQueueRegistry, QueueRegistryError } from '../review-queue';
import {
  type CaseStore,
  caseReasonDecisions,
  caseVisible,
  createSafetyCases,
  isSafetyCaseKind,
  MINOR_REASON_CATEGORY,
  safetyCaseEvents,
  type SafetyCaseEvents,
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

describe('the reasons a decision may give (P-0807, TRX-582)', () => {
  test('MOD-05’s under-18 category is the one decide refuses', () => {
    expect(MINOR_REASON_CATEGORY).toBe(MINOR_CATEGORY);
  });

  test('a reason with a member message allows every decision a case can carry out', () => {
    expect(caseReasonDecisions({ category: 'harassment', member_message_key: 'm.k' })).toEqual([
      'dismiss',
      'warn',
      'restrict',
      'suspend',
      'ban',
      'escalate',
    ]);
  });

  test('an under-18 reason is never a warning, restriction or suspension (rule 15)', () => {
    expect(caseReasonDecisions({ category: 'minor', member_message_key: 'm.k' })).toEqual([
      'dismiss',
      'ban',
      'escalate',
    ]);
  });

  test('without a member message: no restriction or suspension (MOD-05’s command needs one)', () => {
    expect(caseReasonDecisions({ category: 'spam', member_message_key: null })).toEqual([
      'dismiss',
      'warn',
      'ban',
      'escalate',
    ]);
  });

  test('never a decision a case cannot carry out (GAP-MOD09-41)', () => {
    const offered = new Set(
      caseReasonDecisions({ category: 'harassment', member_message_key: 'm.k' }),
    );
    for (const decision of CASE_DECISIONS) {
      expect(offered.has(decision)).toBe(routeDecision(decision).kind !== 'not_allowed');
    }
  });
});

describe('the service: events after commit', () => {
  const effects = {
    queue: 'report',
    country: 'NG',
    caseId: ME,
    status: 'claimed',
    claimedBy: ME,
    countsChanged: true,
  };
  const view = { id: ME } as never;
  const actor = { context: {} as never, adminId: ME, scopes: [] };
  const fakeStore = (decide: CaseStore['decide']): CaseStore => ({
    list: () => Promise.resolve({ items: [] } as never),
    detail: () => Promise.resolve(view),
    reasons: () => Promise.resolve({ items: [] }),
    ladder: () => Promise.resolve({ ladder_version: 1, items: [] }),
    claimNext: () => Promise.resolve({ case: view, effects }),
    claim: () => Promise.resolve({ case: view, effects }),
    release: () => Promise.resolve({ case: view, effects: { ...effects, claimedBy: null } }),
    assign: () => Promise.resolve({ case: view, effects }),
    decide,
  });
  const recorder = () => {
    const seen: string[] = [];
    const events: SafetyCaseEvents = {
      caseClaimed: (e) => {
        seen.push(`claimed:${e.claimedBy ?? 'none'}`);
        return Promise.resolve();
      },
      caseUpdated: (e) => {
        seen.push(`updated:${e.status}`);
        return Promise.resolve();
      },
      queueCounts: () => {
        seen.push('counts');
        return Promise.resolve();
      },
    };
    return { seen, events };
  };

  test('rule 20: a ban sent for approval answers the approval, announces the update, no counts', async () => {
    const { seen, events } = recorder();
    const cases = createSafetyCases({
      store: fakeStore(() =>
        Promise.resolve({
          kind: 'pending_approval',
          approvalId: OTHER,
          expiresAt: '2026-12-15T00:00:00.000Z',
          effects: { ...effects, countsChanged: false },
        }),
      ),
      claimTimeoutMinutes: () => Promise.resolve(30),
      events,
    });
    expect(await cases.decide(actor, ME, { decision: 'ban' } as never)).toEqual({
      kind: 'pending_approval',
      approvalId: OTHER,
      expiresAt: '2026-12-15T00:00:00.000Z',
    });
    expect(seen).toEqual(['updated:claimed']);
  });

  test('claim, claim-next, release and assign announce; a failed event is logged, never thrown', async () => {
    const { seen, events } = recorder();
    const warned: string[] = [];
    const cases = createSafetyCases({
      store: fakeStore(() => Promise.reject(new Error('unused'))),
      claimTimeoutMinutes: () => Promise.resolve(30),
      events: { ...events, queueCounts: () => Promise.reject(new Error('hub down')) },
      warn: (message) => warned.push(message),
    });
    expect(await cases.claim(actor, ME)).toBe(view);
    expect(await cases.claimNext(actor, { kind: 'report', reason: 'r' })).toBe(view);
    expect(await cases.release(actor, ME)).toBe(view);
    expect(await cases.assign(actor, ME, { admin_id: OTHER })).toBe(view);
    expect(seen).toEqual([
      `claimed:${ME}`,
      `claimed:${ME}`,
      'claimed:none',
      `claimed:${ME}`,
      'updated:claimed',
    ]);
    expect(warned.length).toBe(4);
    expect(await cases.detail(actor, ME)).toBe(view);
    expect(await cases.list(actor, {} as never)).toEqual({ items: [] } as never);
  });

  test('without a hub nothing is announced', async () => {
    const cases = createSafetyCases({
      store: fakeStore(() =>
        Promise.resolve({
          kind: 'decided',
          case: view,
          effects: { ...effects, status: 'decided' },
        }),
      ),
      claimTimeoutMinutes: () => Promise.resolve(30),
    });
    expect(await cases.decide(actor, ME, { decision: 'dismiss' } as never)).toEqual({
      kind: 'decided',
      case: view,
    });
  });
});

describe('the hub adapter', () => {
  test('case.claimed, case.updated and queue.counts go to cases.read, scoped by queue, country and claimant (P-1236)', async () => {
    const sent: unknown[] = [];
    const events = safetyCaseEvents({
      publishToAll: (event) => {
        sent.push(event);
        return Promise.resolve();
      },
    });
    await events.caseClaimed({ queue: 'report', caseIds: [ME], claimedBy: ME, country: 'NG' });
    await events.caseUpdated({
      queue: 'report',
      caseIds: [ME],
      status: 'decided',
      country: null,
      claimedBy: null,
    });
    await events.queueCounts({ queue: 'report', country: 'GH' });
    expect(sent).toEqual([
      {
        type: 'case.claimed',
        data: { queue: 'report', case_ids: [ME], media_id: null, claimed_by: ME },
        permission: 'cases.read',
        scope: { rule: 'cases', queue: 'report', country: 'NG', owner: ME },
      },
      {
        type: 'case.updated',
        data: { queue: 'report', case_ids: [ME], status: 'decided' },
        permission: 'cases.read',
        scope: { rule: 'cases', queue: 'report' },
      },
      {
        type: 'queue.counts',
        data: { queue: 'report' },
        permission: 'cases.read',
        scope: { rule: 'cases', queue: 'report', country: 'GH' },
      },
    ]);
  });
});
