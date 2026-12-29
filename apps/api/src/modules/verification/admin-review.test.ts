import { describe, expect, test } from 'bun:test';
import { createQueueRegistry, QueueRegistryError } from '../review-queue';
import type { BadgeReviewStore, BadgeReviewView, BanRequester } from './application/review-ports';
import {
  badgeEvents,
  banRequesterFrom,
  createBadgeReview,
  MEMBER_BAN_ACTION,
  NEVER_A_FIX_STEP,
  planBadgeDecision,
  registerBadgeQueue,
} from './index';

// MOD-06-API-07 without a database: the decision rules (13–16), the
// fake, the queue registration, the stream events and "Also ban" after commit (rule 16).

describe('A12 decision plan (rules 13–16)', () => {
  test('approve: approved, approve_badge, N12, no reason', () => {
    expect(planBadgeDecision({ decision: 'approve' })).toMatchObject({
      status: 'approved',
      action: 'approve_badge',
      audit: 'badge.approve',
      template: 'N12',
      reasonDomain: null,
    });
    expect(planBadgeDecision({ decision: 'approve', reason_code: 'identity' })).toEqual({
      errors: [{ path: 'reason_code', code: 'not_allowed', message: expect.any(String) }],
    });
  });

  test('needs fix: exactly one step, never pay; reason and member message required (rule 14)', () => {
    expect(
      planBadgeDecision({
        decision: 'needs_fix',
        fix_step: 'photo',
        reason_code: 'photo_filter',
        member_message_key: 'badge.fix.photo_filter',
      }),
    ).toMatchObject({
      status: 'needs_fix',
      action: 'badge_needs_fix',
      audit: 'badge.needs_fix',
      fixStep: 'photo',
      reasonDomain: 'badge_fix',
      template: 'N13',
    });
    const paths = (input: Parameters<typeof planBadgeDecision>[0]) => {
      const plan = planBadgeDecision(input);
      return 'errors' in plan ? plan.errors.map((e) => `${e.path}:${e.code}`) : [];
    };
    expect(paths({ decision: 'needs_fix' })).toEqual([
      'reason_code:required',
      'member_message_key:required',
      'fix_step:required',
    ]);
    expect(
      paths({
        decision: 'needs_fix',
        fix_step: NEVER_A_FIX_STEP,
        reason_code: 'photo_filter',
        member_message_key: 'badge.fix.photo_filter',
      }),
    ).toEqual(['fix_step:not_allowed']);
    expect(
      paths({
        decision: 'needs_fix',
        fix_step: 'photo',
        reason_code: 'photo_filter',
        member_message_key: 'badge.fix.photo_filter',
        is_fraud: true,
      }),
    ).toEqual(['is_fraud:not_allowed']);
  });

  test('not approved: N29 unless fraud; fraud has no notice and may ask a ban', () => {
    const base = {
      decision: 'not_approved' as const,
      reason_code: 'identity',
      member_message_key: 'badge.not_approved.identity',
    };
    expect(planBadgeDecision(base)).toMatchObject({
      status: 'not_approved',
      action: 'reject_badge',
      audit: 'badge.not_approve',
      template: 'N29',
      isFraud: false,
      alsoBan: false,
    });
    expect(planBadgeDecision({ ...base, is_fraud: true, also_ban: true })).toMatchObject({
      template: null,
      isFraud: true,
      alsoBan: true,
    });
    expect(planBadgeDecision({ ...base, also_ban: true })).toEqual({
      errors: [{ path: 'also_ban', code: 'not_allowed', message: expect.any(String) }],
    });
    expect(planBadgeDecision({ ...base, fix_step: 'photo' })).toEqual({
      errors: [{ path: 'fix_step', code: 'not_allowed', message: expect.any(String) }],
    });
  });
});

describe('the badge_review queue and its events', () => {
  test('registers badge_review under badges.review, once', () => {
    const registry = createQueueRegistry();
    registerBadgeQueue(registry);
    expect(registry.byCaseKind('badge_review')).toEqual({
      key: 'badge_review',
      caseKinds: ['badge_review'],
      permission: 'badges.review',
    });
    expect(() => registerBadgeQueue(registry)).toThrow(QueueRegistryError);
  });

  test('case.claimed and queue.counts go to badges.review, scoped by queue and country', async () => {
    const sent: unknown[] = [];
    const events = badgeEvents({
      publishToAll: (event) => {
        sent.push(event);
        return Promise.resolve();
      },
    });
    const caseId = crypto.randomUUID();
    await events.caseClaimed({ caseIds: [caseId], claimedBy: null, country: 'NG' });
    await events.caseClaimed({ caseIds: [], claimedBy: null, country: 'NG' });
    await events.queueCounts({ country: null });
    expect(sent).toEqual([
      {
        type: 'case.claimed',
        data: { queue: 'badge_review', case_ids: [caseId], media_id: null, claimed_by: null },
        permission: 'badges.review',
        scope: { rule: 'review', queue: 'badge_review', country: 'NG' },
      },
      {
        type: 'queue.counts',
        data: { queue: 'badge_review' },
        permission: 'badges.review',
        scope: { rule: 'review', queue: 'badge_review' },
      },
    ]);
  });
});

describe('"Also ban" after the decision (rule 16; coordinator, 12 Dec 2026)', () => {
  const review = {
    case: { id: crypto.randomUUID(), pending_approval_id: null },
  } as unknown as BadgeReviewView;
  const memberId = crypto.randomUUID();
  const caseId = crypto.randomUUID();
  const store = (recorded: string[]) =>
    ({
      decide: () =>
        Promise.resolve({
          review,
          effects: { caseIds: [caseId], country: 'NG' },
          ban: { memberId, caseId, country: 'NG' },
          approvedMemberId: null,
        }),
      recordBanApproval: (_actor: unknown, id: string, approvalId: string) => {
        recorded.push(`${id}:${approvalId}`);
        return Promise.resolve();
      },
    }) as unknown as BadgeReviewStore;
  const body = {
    decision: 'not_approved' as const,
    reason_code: 'fraud_ban_evasion',
    member_message_key: 'badge.not_approved.identity',
    is_fraud: true,
    also_ban: true,
    reason: 'the same face as a banned account',
  };
  const actor = {
    context: { actorKind: 'admin' as const, adminId: 'a' },
    adminId: 'a',
    scopes: [],
  };
  const approvalActor = { caller: { ip: null, userAgent: null }, adminId: 'a', sessionId: 's' };
  const service = (ban: BanRequester | undefined, recorded: string[] = []) =>
    createBadgeReview({
      store: store(recorded),
      config: { claimTimeoutMinutes: () => Promise.resolve(30) },
      ...(ban ? { ban } : {}),
    });
  const requester = (answer: Awaited<ReturnType<BanRequester['request']>>, asked: unknown[]) => ({
    available: () => true,
    request: (who: unknown, input: unknown) => {
      asked.push([who, input]);
      return Promise.resolve(answer);
    },
  });

  test('a decider without users.ban asks nothing: ban_requested false, cause permission', async () => {
    const asked: unknown[] = [];
    const answer = await service(requester({ ok: true, approvalId: 'x' }, asked)).decide(
      actor,
      'app',
      body,
      { approvalActor, authority: () => Promise.resolve('permission') },
    );
    expect(asked).toEqual([]);
    expect(answer).toMatchObject({ ban_requested: false, ban_cause: 'permission' });
  });

  test('with users.ban: the approval is asked and its id recorded on the case', async () => {
    const asked: unknown[] = [];
    const recorded: string[] = [];
    const approvalId = crypto.randomUUID();
    const answer = await service(requester({ ok: true, approvalId }, asked), recorded).decide(
      actor,
      'app',
      body,
      { approvalActor, authority: () => Promise.resolve(null) },
    );
    expect(asked).toEqual([[approvalActor, { memberId, reason: body.reason }]]);
    expect(recorded).toEqual([`${caseId}:${approvalId}`]);
    expect(answer).toMatchObject({
      ban_requested: true,
      ban_cause: null,
      ban_approval_id: approvalId,
      case: { pending_approval_id: approvalId },
    });
  });

  test('no member.ban executor: unavailable; an engine refusal: its code; the decision stands', async () => {
    const authority = { approvalActor, authority: () => Promise.resolve(null) };
    expect(await service(undefined).decide(actor, 'app', body, authority)).toMatchObject({
      ban_requested: false,
      ban_cause: 'unavailable',
    });
    expect(
      await service({
        available: () => false,
        request: () => Promise.reject(new Error('no')),
      }).decide(actor, 'app', body, authority),
    ).toMatchObject({ ban_requested: false, ban_cause: 'unavailable' });
    expect(
      await service(requester({ ok: false, code: 'illegal_state' }, [])).decide(
        actor,
        'app',
        body,
        authority,
      ),
    ).toMatchObject({ ban_requested: false, ban_cause: 'illegal_state' });
    expect(
      await service({
        available: () => true,
        request: () => Promise.reject(new Error('boom')),
      }).decide(actor, 'app', body, authority),
    ).toMatchObject({ ban_requested: false, ban_cause: 'unavailable' });
  });

  test('banRequesterFrom: available only with a member.ban executor; asks with fake_identity', async () => {
    const calls: unknown[] = [];
    const access = (registered: boolean) =>
      ({
        approvalRegistry: {
          get: (action: string) => (registered && action === MEMBER_BAN_ACTION ? {} : undefined),
        },
        approvals: {
          request: (who: unknown, input: unknown) => {
            calls.push(input);
            return Promise.resolve({ ok: true, approvalId: 'ap', expiresAt: new Date() });
          },
        },
      }) as never;
    expect(banRequesterFrom(access(false)).available()).toBe(false);
    const ban = banRequesterFrom(access(true));
    expect(ban.available()).toBe(true);
    expect(await ban.request(approvalActor, { memberId, reason: 'r' })).toEqual({
      ok: true,
      approvalId: 'ap',
    });
    expect(calls).toEqual([
      {
        action: 'member.ban',
        targetId: memberId,
        change: { reason_code: 'fake_identity' },
        reason: 'r',
      },
    ]);
  });
});

describe('an approval tells the member (GAP-MOD06-18, P-0960)', () => {
  const review = { case: null } as unknown as BadgeReviewView;
  const memberId = crypto.randomUUID();
  const actor = {
    context: { actorKind: 'admin' as const, adminId: 'a' },
    adminId: 'a',
    scopes: [],
  };
  const decided = (approvedMemberId: string | null, withdrawnMemberId: string | null = null) =>
    ({
      decide: () =>
        Promise.resolve({
          review,
          effects: { caseIds: [], country: 'NG' },
          ban: null,
          approvedMemberId,
          withdrawnMemberId,
        }),
    }) as unknown as BadgeReviewStore;
  const run = async (
    approvedMemberId: string | null,
    fails = false,
    withdrawnMemberId: string | null = null,
  ) => {
    const told: string[] = [];
    const warned: string[] = [];
    const answer = await createBadgeReview({
      store: decided(approvedMemberId, withdrawnMemberId),
      config: { claimTimeoutMinutes: () => Promise.resolve(30) },
      signal: {
        entitlementsChanged: (id) => {
          told.push(id);
          return fails ? Promise.reject(new Error('redis down')) : Promise.resolve();
        },
      },
      warn: (message) => warned.push(message),
    }).decide(actor, 'app', { decision: 'approve', reason: 'checked' });
    return { told, warned, answer };
  };

  test('approved: the member is signalled once, after the decision', async () => {
    expect(await run(memberId)).toEqual({ told: [memberId], warned: [], answer: review });
  });

  test('no member approved (needs fix, not approved): no signal', async () => {
    expect((await run(null)).told).toEqual([]);
  });

  test('MOD-06 rule 23 (P-0967): a failed forced re-verification withdrew the badge, so the member is signalled once', async () => {
    expect(await run(null, false, memberId)).toEqual({
      told: [memberId],
      warned: [],
      answer: review,
    });
  });

  test('a failed signal is logged and the decision stands', async () => {
    expect(await run(memberId, true)).toEqual({
      told: [memberId],
      warned: ['entitlements.changed failed after commit'],
      answer: review,
    });
  });
});
