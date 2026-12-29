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
import { signedAppealMedia } from './infrastructure/appeal-store';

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

// P-1043 (TRX-819; survey P-1040): appeal evidence is signed with the report evidence path's
// checks: an asset must be `active`, and a rendition's key must be in the member's own layout.
describe('appeal evidence signing (P-1043)', () => {
  const USER = '0193f1a2-0000-7000-8000-0000000000a1';
  const MEDIA = '0193f1a2-0000-7000-8000-0000000000b1';
  const STRANGER = '0193f1a2-0000-7000-8000-0000000000a9';
  const signedKeys: string[] = [];
  const storage = {
    presignDownload: (ref: { bucket: string; key: string }) => {
      signedKeys.push(`${ref.bucket}/${ref.key}`);
      return {
        url: `https://signed.example.test/${ref.bucket}/${ref.key}`,
        expiresAt: new Date(0),
      };
    },
  } as unknown as Parameters<typeof signedAppealMedia>[1];
  const photo = (over: Record<string, unknown> = {}) => ({
    media_id: MEDIA,
    user_id: USER,
    kind: 'photo',
    status: 'active',
    storage_key: `u/${USER}/${MEDIA}`,
    variants: { review: { key: `u/${USER}/${MEDIA}/review.jpg`, mime: 'image/jpeg' } },
    ...over,
  });
  const none = { media_id: MEDIA, url: null, url_expires_at: null, frozen: false };

  test('an active photo is signed from its own rendition', () => {
    expect(signedAppealMedia(photo(), storage, 150).url).toBe(
      `https://signed.example.test/variants/u/${USER}/${MEDIA}/review.jpg`,
    );
  });

  test('a rejected, hidden or deleted asset is still signed from its own rendition', () => {
    // P-1043 (TRX-819), coordinator ruling 26 Dec 2026: an evidence view must not lose content.
    for (const status of ['rejected', 'hidden', 'deleted']) {
      expect(signedAppealMedia(photo({ status }), storage, 150).url).toBe(
        `https://signed.example.test/variants/u/${USER}/${MEDIA}/review.jpg`,
      );
    }
  });

  test('an unprocessed asset with no rendition yet has nothing to sign', () => {
    signedKeys.length = 0;
    for (const status of ['processing', 'quarantine']) {
      expect(signedAppealMedia(photo({ status, variants: null }), storage, 150)).toEqual(none);
      expect(signedAppealMedia(photo({ status, variants: {} }), storage, 150)).toEqual(none);
      // Evidence uploads keep their own rule: the clean copy only once processed.
      expect(
        signedAppealMedia(photo({ kind: 'evidence', status, variants: null }), storage, 150),
      ).toEqual(none);
    }
    expect(signedKeys).toEqual([]);
  });

  test("a key outside the member's own layout is not signed, rendition or evidence", () => {
    signedKeys.length = 0;
    const variants = (key: string) => ({ review: { key, mime: 'image/jpeg' } });
    for (const key of [
      `u/${STRANGER}/${MEDIA}/review.jpg`,
      `u/${USER}/${STRANGER}/review.jpg`,
      `u/${USER}/${MEDIA}/../x.jpg`,
      'quarantine/anything.jpg',
    ]) {
      expect(signedAppealMedia(photo({ variants: variants(key) }), storage, 150)).toEqual(none);
    }
    // A rendition with no media type is not one `media.process` wrote.
    expect(
      signedAppealMedia(
        photo({ variants: { review: { key: `u/${USER}/${MEDIA}/review.jpg` } } }),
        storage,
        150,
      ),
    ).toEqual(none);
    expect(
      signedAppealMedia(
        photo({ kind: 'evidence', storage_key: `u/${STRANGER}/${MEDIA}`, variants: null }),
        storage,
        150,
      ),
    ).toEqual(none);
    expect(signedKeys).toEqual([]);
  });
});
