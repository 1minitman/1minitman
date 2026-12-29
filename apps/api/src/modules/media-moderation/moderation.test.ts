import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import { createQueueRegistry } from '../review-queue';
import type { ModerationStore, WriteEffects } from './application/ports';
import {
  createModeration,
  moderationEvents,
  noMemberNotice,
  planMediaDecision,
  planPromptDecision,
  registerModerationQueues,
} from './index';
import type { MediaState } from './domain/decisions';

// A13's rules and service without a database (MOD-04-API-05, rules 16–20; TRX-206).

const photo = (over: Partial<MediaState> = {}): MediaState => ({
  kind: 'photo',
  status: 'processing',
  moderationStatus: 'flagged',
  faceMatch: 'match',
  colourFilter: false,
  isMain: false,
  ...over,
});

describe('media decisions (rules 16–18)', () => {
  test('approve goes live; a manual face review needs match or no match first', () => {
    expect(planMediaDecision(photo(), { decision: 'approve' })).toMatchObject({
      status: 'active',
      moderationStatus: 'approved',
      audit: 'media.approve',
      slot: 'unhide',
    });
    expect(
      planMediaDecision(photo({ faceMatch: 'manual_review' }), { decision: 'approve' }),
    ).toMatchObject({
      code: 'validation',
      path: 'face_match',
      error: 'required',
    });
    expect(
      planMediaDecision(photo({ faceMatch: 'manual_review' }), {
        decision: 'approve',
        faceMatch: 'match',
      }),
    ).toMatchObject({ faceMatch: 'match', status: 'active' });
  });

  test('approve refuses what the CHECKs refuse, in words: no match, a colour filter', () => {
    const noMatch = planMediaDecision(photo({ faceMatch: 'manual_review' }), {
      decision: 'approve',
      faceMatch: 'no_match',
    });
    expect(noMatch).toMatchObject({ code: 'illegal_state' });
    expect(planMediaDecision(photo({ colourFilter: true }), { decision: 'approve' })).toMatchObject(
      {
        code: 'illegal_state',
      },
    );
    // A clip may carry a filter; a voice note has no face rule.
    expect(
      planMediaDecision(photo({ kind: 'clip', colourFilter: true }), { decision: 'approve' }),
    ).toMatchObject({
      status: 'active',
    });
    expect(
      planMediaDecision(photo({ kind: 'voice_prompt', faceMatch: 'not_required' }), {
        decision: 'approve',
      }),
    ).toMatchObject({ status: 'active' });
    expect(planMediaDecision(photo({ faceMatch: 'pending' }), { decision: 'approve' })).toEqual({
      code: 'media_not_ready',
    });
  });

  test('a face decision only where a manual face review waits; deleted media takes none', () => {
    expect(
      planMediaDecision(photo(), {
        decision: 'reject',
        faceMatch: 'no_match',
        reasonCode: 'nudity',
      }),
    ).toMatchObject({
      code: 'validation',
      error: 'not_allowed',
    });
    expect(planMediaDecision(photo({ status: 'deleted' }), { decision: 'hide' })).toMatchObject({
      code: 'illegal_state',
    });
  });

  test('reject needs a reason and frees the slot; the member is told (rule 17)', () => {
    expect(planMediaDecision(photo(), { decision: 'reject' })).toMatchObject({
      code: 'validation',
      path: 'reason_code',
    });
    expect(planMediaDecision(photo(), { decision: 'reject', reasonCode: 'nudity' })).toMatchObject({
      status: 'rejected',
      moderationStatus: 'rejected',
      slot: 'remove',
      notify: true,
      audit: 'media.reject',
    });
  });

  test('hide: a main photo hides the profile, another its slot; escalate changes no media (rule 18)', () => {
    expect(planMediaDecision(photo({ isMain: true }), { decision: 'hide' })).toMatchObject({
      status: 'hidden',
      slot: 'none',
      hideProfile: true,
    });
    expect(planMediaDecision(photo(), { decision: 'hide' })).toMatchObject({
      slot: 'hide',
      hideProfile: false,
    });
    // A rejected main photo leaves no main: the slot goes and the profile is hidden too.
    expect(
      planMediaDecision(photo({ isMain: true }), { decision: 'reject', reasonCode: 'nudity' }),
    ).toMatchObject({ slot: 'remove', hideProfile: true });
    expect(planMediaDecision(photo(), { decision: 'reject', reasonCode: 'nudity' })).toMatchObject({
      hideProfile: false,
    });
    expect(planMediaDecision(photo(), { decision: 'escalate' })).toMatchObject({
      status: 'processing',
      cases: 'escalate',
      audit: 'media.escalate',
    });
  });
});

describe('prompt decisions (rule 19, GAP-MOD04-12)', () => {
  test('approve; remove needs a reason, and is refused in production until the reasons exist', () => {
    expect(planPromptDecision({ removed: false }, { decision: 'approve' }, true)).toMatchObject({
      audit: 'prompt.approve',
      remove: false,
    });
    expect(planPromptDecision({ removed: false }, { decision: 'remove' }, false)).toMatchObject({
      code: 'validation',
    });
    expect(
      planPromptDecision({ removed: false }, { decision: 'remove', reasonCode: 'spam_text' }, true),
    ).toMatchObject({ code: 'illegal_state' });
    expect(
      planPromptDecision(
        { removed: false },
        { decision: 'remove', reasonCode: 'spam_text' },
        false,
      ),
    ).toMatchObject({ remove: true, action: 'remove_content', audit: 'prompt.remove' });
    expect(planPromptDecision({ removed: true }, { decision: 'approve' }, false)).toMatchObject({
      code: 'illegal_state',
    });
  });
});

const effects = (over: Partial<WriteEffects> = {}): WriteEffects => ({
  memberId: 'm1',
  country: 'NG',
  queues: ['media_review'],
  notify: { kind: 'media_rejected', reasonCode: 'nudity', memberMessageKey: 'media.reject.nudity' },
  ...over,
});

const fakeStore = (): ModerationStore => ({
  rejectReasons: () => Promise.resolve([]),
  queue: () => Promise.resolve({ items: [] }),
  detail: () => Promise.resolve({ media_id: 'x' }),
  claim: () => Promise.resolve({ media_id: 'x', cases: [], effects: effects({ notify: null }) }),
  release: () => Promise.resolve({ media_id: 'x', cases: [], effects: effects({ notify: null }) }),
  decide: () =>
    Promise.resolve({
      media_id: 'x',
      status: 'rejected',
      moderation_status: 'rejected',
      face_match: 'match',
      cases: [],
      effects: effects(),
    }),
  bulkDecide: () => Promise.resolve({ decided: 1, media_ids: ['x'], effects: [effects()] }),
  decidePrompt: () =>
    Promise.resolve({
      answer_id: 'a',
      moderation_status: 'rejected',
      removed_at: null,
      effects: effects({
        notify: { kind: 'prompt_removed', reasonCode: 'spam_text', memberMessageKey: null },
      }),
    }),
});

describe('the moderation service', () => {
  const actor = { context: { actorKind: 'system' as const }, adminId: 'admin-1', scopes: [] };

  const wired = (max = 50) => {
    const seen = {
      events: [] as string[],
      notices: [] as string[],
      warnings: 0,
    };
    const moderation = createModeration({
      store: fakeStore(),
      config: {
        claimTimeoutMinutes: () => Promise.resolve(30),
        bulkDecideMax: () => Promise.resolve(max),
      },
      production: false,
      events: {
        caseClaimed: (e) => {
          seen.events.push(`claimed:${e.queue}:${e.claimedBy}`);
          return Promise.resolve();
        },
        queueCounts: (e) => {
          seen.events.push(`counts:${e.queue}`);
          return Promise.resolve();
        },
      },
      notify: (n) => {
        seen.notices.push(`${n.kind}:${n.reasonCode}:${n.memberMessageKey ?? '-'}`);
        return Promise.reject(new Error('mail down'));
      },
      warn: () => {
        seen.warnings += 1;
      },
    });
    return { moderation, seen };
  };

  test('after a decision: queue counts and the notice; a failed effect is logged', async () => {
    const { moderation, seen } = wired();
    expect(
      await moderation.decide(actor, 'x', { decision: 'reject', reason: 'r' } as never),
    ).not.toHaveProperty('effects');
    expect(seen.events).toEqual(['counts:media_review']);
    expect(seen.notices).toEqual(['media_rejected:nudity:media.reject.nudity']);
    expect(seen.warnings).toBe(1);
    await moderation.decidePrompt(actor, 'a', { decision: 'remove', reason: 'r' } as never);
    expect(seen.notices.at(-1)).toBe('prompt_removed:spam_text:-');
  });

  test('claim and release announce the holder; reads pass through', async () => {
    const { moderation, seen } = wired();
    await moderation.claim(actor, 'x');
    await moderation.release(actor, 'x');
    expect(seen.events).toEqual(['claimed:media_review:admin-1', 'claimed:media_review:null']);
    expect(await moderation.queue(actor, {} as never)).toEqual({ items: [] });
    expect(await moderation.detail(actor, 'x')).toEqual({ media_id: 'x' });
  });

  test('bulk: refused above media.bulk_decide_max, never above 50 (rule 20)', async () => {
    const { moderation } = wired(2);
    const three = { decision: 'approve', media_ids: ['a', 'b', 'c'], reason: 'r' } as never;
    await expect(moderation.bulkDecide(actor, three)).rejects.toBeInstanceOf(ProblemError);
    expect(
      await moderation.bulkDecide(actor, {
        decision: 'approve',
        media_ids: ['a', 'a'],
        reason: 'r',
      } as never),
    ).toEqual({
      decided: 1,
      media_ids: ['x'],
    });
    const { moderation: generous } = wired(500);
    const many = Array.from({ length: 51 }, (_, i) => String(i));
    await expect(
      generous.bulkDecide(actor, { decision: 'approve', media_ids: many, reason: 'r' } as never),
    ).rejects.toBeInstanceOf(ProblemError);
  });

  test('without events or notice a decision still answers', async () => {
    const moderation = createModeration({
      store: fakeStore(),
      config: {
        claimTimeoutMinutes: () => Promise.resolve(30),
        bulkDecideMax: () => Promise.resolve(50),
      },
      production: true,
    });
    expect(await moderation.decide(actor, 'x', {} as never)).toMatchObject({ status: 'rejected' });
    expect(
      await noMemberNotice({
        kind: 'media_rejected',
        memberId: 'm',
        reasonCode: 'nudity',
        memberMessageKey: 'media.reject.nudity',
      }),
    ).toBeUndefined();
  });
});

describe('queues and stream events', () => {
  test('A13 registers its two case queues and the prompt queue under media.moderate', () => {
    const registry = createQueueRegistry();
    registerModerationQueues(registry);
    expect(registry.all().map((q) => q.key)).toEqual([
      'face_mismatch_review',
      'media_review',
      'prompts',
    ]);
    expect(registry.byCaseKind('media_review')?.permission).toBe('media.moderate');
  });

  test('case.claimed and queue.counts go to media.moderate, scoped by queue and country', async () => {
    const sent: unknown[] = [];
    const events = moderationEvents({
      publishToAll: (event: unknown) => {
        sent.push(event);
        return Promise.resolve(1);
      },
    } as never);
    await events.caseClaimed({
      queue: 'media_review',
      caseIds: ['c'],
      mediaId: 'm',
      claimedBy: null,
      country: 'NG',
    });
    await events.queueCounts({ queue: 'prompts', country: null });
    expect(sent).toEqual([
      {
        type: 'case.claimed',
        data: { queue: 'media_review', case_ids: ['c'], media_id: 'm', claimed_by: null },
        permission: 'media.moderate',
        scope: { rule: 'review', queue: 'media_review', country: 'NG' },
      },
      {
        type: 'queue.counts',
        data: { queue: 'prompts' },
        permission: 'media.moderate',
        scope: { rule: 'review', queue: 'prompts' },
      },
    ]);
  });
});
