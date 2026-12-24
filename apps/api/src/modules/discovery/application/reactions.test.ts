import type { Tx } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import { createLogger } from '../../../platform/logger';
import type { PendingActionCapture } from './pending-action-capture';

/** A capture that stores nothing: these tests check the route, not MOD-06's store. */
const noPendingActionCapture: PendingActionCapture = { capture: () => Promise.resolve() };
import type { ReactionStore } from './ports';
import { createReactions, hourBucket, outboxKeys } from './reactions';
import { previousDay } from './served-set';

// MOD-07-API-04: the reaction service over a fake store, for what the PostgreSQL suite cannot
// reach (an account gone mid-request) and the pure helpers.

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const TARGET = '01936f8e-0000-7000-8000-000000000002';
const tx = { transaction: (fn: (savepoint: Tx) => Promise<unknown>) => fn(tx) } as unknown as Tx;

const store = (overrides: Partial<ReactionStore> = {}): ReactionStore => ({
  inMemberTx: (_memberId, fn) => fn(tx),
  localDay: () => Promise.resolve('2026-12-12'),
  isReplay: () => Promise.resolve(false),
  lockPairMatch: () => Promise.resolve(null),
  targetAvailable: () => Promise.resolve(true),
  record: () => Promise.resolve({ ok: false, refusal: 'unknown_actor' }),
  undo: () => Promise.resolve({ ok: false, refusal: 'nothing_to_undo' }),
  undoUntil: () => Promise.resolve(null),
  introWindow: () => Promise.resolve({ expiresAt: new Date(), hoursLeft: 24 }),
  firstName: () => Promise.resolve('Zara'),
  hasEntitlement: () => Promise.resolve(false),
  ...overrides,
});

const service = (s: ReactionStore) =>
  createReactions({
    store: s,
    servedSet: { has: () => Promise.resolve(true), add: () => Promise.resolve() },
    pendingCapture: noPendingActionCapture,
    restrictionCheckFor: () => ({ restrictedFrom: () => Promise.resolve(false) }),
    outbox: { enqueue: () => Promise.resolve() },
    publish: () => Promise.resolve(),
    logger: createLogger('error'),
    specLedger: {
      read: () => Promise.resolve({ used: 0, limit: null }),
      reactedOn: () => Promise.resolve(false),
      spend: () => Promise.resolve({ allowed: true, used: 1, limit: null }),
      role: () => Promise.resolve('ACTIVE'),
    },
    quotaCache: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
  });

const input = {
  targetId: TARGET,
  kind: 'like' as const,
  clientReactionId: MEMBER,
  surface: 'for_you' as const,
};

describe('reaction service', () => {
  test('an account gone mid-request is a fault, not a refusal', async () => {
    await expect(service(store()).react(MEMBER, input)).rejects.toThrow(
      'reaction by an unknown member',
    );
  });

  test('self is refused before the transaction', async () => {
    let opened = false;
    const s = store({
      inMemberTx: () => {
        opened = true;
        return Promise.reject(new Error('not reached'));
      },
    });
    const error = await service(s)
      .react(MEMBER, { ...input, targetId: MEMBER })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemError);
    expect((error as ProblemError).code).toBe('validation');
    expect(opened).toBe(false);
  });

  test('the pending-capture placeholder captures nothing and resolves', async () => {
    await expect(
      noPendingActionCapture.capture(tx, {
        memberId: MEMBER,
        kind: 'like',
        targetId: TARGET,
        surface: 'for_you',
        clientReactionId: MEMBER,
      }),
    ).resolves.toBeUndefined();
  });

  test('hourly outbox keys and the previous local day', () => {
    const at = new Date('2026-12-12T09:59:59.999Z');
    expect(hourBucket(at)).toBe('2026-12-12T09');
    expect(outboxKeys.n01(at)).toBe('n01:2026-12-12T09');
    expect(outboxKeys.n02(new Date('2026-12-12T10:00:00Z'))).toBe('n02:2026-12-12T10');
    expect(outboxKeys.n03('m-1')).toBe('n03:m-1');
    expect(previousDay('2026-03-01')).toBe('2026-02-28');
    expect(previousDay('2027-01-01')).toBe('2026-12-31');
  });
});
