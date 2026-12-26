import {
  checkingInterval,
  createProfileCalls,
  faceStatus,
  dayOf,
  mainPhoto,
  missingInPlanOrder,
  moveSlot,
  orderOf,
  slotBadge,
  slotCap,
  slotsOf,
  tierOf,
} from './profile';
import type { Me } from './settings';

type Slot = Me['media'][number];
const slot = (extra: Partial<Slot>): Slot => ({
  media_id: '0190f0f0-0000-7000-8000-0000000000b1',
  kind: 'photo',
  position: 1,
  is_main: true,
  status: 'active',
  face_match: 'match',
  moderation_status: 'approved',
  hidden_reason: null,
  url: 'https://media.example.test/main.webp',
  url_expires_at: '2026-12-18T12:00:00.000Z',
  ...extra,
});

describe('D14 profile helpers (P-0663)', () => {
  test('the ring tier: unverified basic, verified Black Badge, CLASSIC premium, SUPER gold', () => {
    expect(
      (['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'] as const).map(tierOf),
    ).toEqual(['basic', 'basic', 'blackBadge', 'premium', 'gold']);
  });

  test('the main photo is the main photo slot with a URL, never a clip or one still processing', () => {
    const main = slot({});
    expect(mainPhoto([slot({ is_main: false, position: 2 }), main])).toBe(main);
    expect(mainPhoto([slot({ url: null })])).toBeNull();
    expect(mainPhoto([slot({ kind: 'clip' })])).toBeNull();
    expect(mainPhoto([])).toBeNull();
  });

  test("the hint's missing elements come in the plan's order, not the API's weight order", () => {
    expect(missingInPlanOrder(['voice_prompt', 'photos'])).toEqual(['photos', 'voice_prompt']);
    expect(missingInPlanOrder(['languages'])).toEqual(['languages']);
    expect(missingInPlanOrder([])).toEqual([]);
  });
});

describe('PM1 helpers (P-0664)', () => {
  const photo = (id: string, position: number, extra: Partial<Slot> = {}): Slot =>
    slot({ media_id: id, position, is_main: false, ...extra });
  const main = photo('m', 1, { is_main: true });
  const [a, b, c] = [photo('a', 2), photo('b', 3), photo('c', 4)];

  test('the caps come from media.photos_max and media.clips_max; null when unlimited', () => {
    const of = (values: Record<string, boolean | number | null>) =>
      ({
        role: 'CLASSIC',
        plan: 'premium',
        is_verified: true,
        is_restricted: false,
        entitlements: values,
      }) as const;
    expect(slotCap(of({ 'media.photos_max': 6, 'media.clips_max': 3 }), 'photo')).toBe(6);
    expect(slotCap(of({ 'media.photos_max': 6, 'media.clips_max': 3 }), 'clip')).toBe(3);
    expect(slotCap(of({ 'media.photos_max': null }), 'photo')).toBeNull();
  });

  test('badges: rejected over checking over main', () => {
    expect(slotBadge(main)).toBe('main');
    expect(slotBadge(a)).toBeNull();
    expect(slotBadge(photo('q', 2, { status: 'quarantine' }))).toBe('checking');
    expect(slotBadge(photo('p', 2, { status: 'processing' }))).toBe('checking');
    expect(slotBadge(photo('f', 2, { face_match: 'pending' }))).toBe('checking');
    expect(slotBadge(photo('r', 2, { moderation_status: 'rejected', is_main: true }))).toBe(
      'rejected',
    );
    // P-0924: taken by an upgrade flow above the cap, it waits for the plan.
    expect(slotBadge(photo('w', 7, { hidden_reason: 'pending_upgrade' }))).toBe('waiting');
    expect(
      slotBadge(photo('wc', 7, { hidden_reason: 'pending_upgrade', status: 'processing' })),
    ).toBe('checking');
  });

  test('a failed upload shows a failed badge, never an endless checking (P-1054)', () => {
    // Processing gave up: its face check and moderation stay pending.
    const failed = photo('x', 2, {
      status: 'failed',
      face_match: 'pending',
      moderation_status: 'pending',
    });
    expect(slotBadge(failed)).toBe('failed');
    expect(slotBadge({ ...failed, is_main: true })).toBe('failed');
    expect(slotBadge({ ...failed, hidden_reason: 'pending_upgrade' })).toBe('failed');
  });

  test('a move keeps the main photo first; one that changes nothing is null', () => {
    const ids = (slots: Slot[] | null) => slots?.map((s) => s.media_id) ?? null;
    expect(ids(moveSlot([main, a, b, c], 3, 1))).toEqual(['m', 'c', 'a', 'b']);
    expect(ids(moveSlot([main, a, b, c], 1, 0))).toBeNull();
    expect(ids(moveSlot([main, a, b, c], 2, 9))).toEqual(['m', 'a', 'c', 'b']);
    expect(ids(moveSlot([main, a, b], 0, 2))).toBeNull();
    expect(ids(moveSlot([a, b, c], 2, 0))).toEqual(['c', 'a', 'b']);
    expect(ids(moveSlot([a, b], 5, 0))).toBeNull();
  });

  test('slots of a kind in position order; the order lists photos then clips', () => {
    const clip = slot({ media_id: 'k', kind: 'clip', position: 1, is_main: false });
    expect(slotsOf([b, clip, main, a], 'photo').map((s) => s.media_id)).toEqual(['m', 'a', 'b']);
    expect(orderOf([main, a], [clip])).toEqual(['m', 'a', 'k']);
  });

  test('the calls: entitlements, and the order sent whole with the slots answered', async () => {
    const GET = jest.fn().mockResolvedValue({
      data: {
        role: 'BASIC',
        plan: 'free',
        is_verified: false,
        is_restricted: false,
        entitlements: {},
      },
    });
    const answered = slot({});
    const PATCH = jest.fn().mockResolvedValue({ data: { media: [answered] } });
    const PUT = jest.fn().mockResolvedValue({ data: undefined });
    const calls = createProfileCalls({ GET, PATCH, PUT, POST: jest.fn(), DELETE: jest.fn() });
    expect((await calls.entitlements()).plan).toBe('free');
    expect(GET).toHaveBeenCalledWith('/v1/me/entitlements');
    expect(await calls.reorder([answered.media_id])).toEqual([answered]);
    expect(PATCH).toHaveBeenCalledWith('/v1/me/media/order', {
      body: { order: [answered.media_id] },
    });
  });

  test('PM3 calls: the profile with If-Match on the version read; the nickname (P-0665)', async () => {
    const profile = {
      nickname: 'Ada',
      nickname_is_default: false,
      nickname_changed_at: null,
      nickname_next_change_at: null,
      intention: 'friends',
      bio: 'Reading',
      height_cm: null,
      relationship_history: null,
      job_title: null,
      employer: null,
      show_employer: false,
      industry_id: null,
      languages: [],
      profile_strength: 40,
      strength_hint: [],
      premium_sections_done: [],
      version: 8,
    };
    const PATCH = jest.fn().mockResolvedValue({ data: profile });
    const PUT = jest.fn().mockResolvedValue({ data: undefined });
    const calls = createProfileCalls({
      GET: jest.fn(),
      PATCH,
      PUT,
      POST: jest.fn(),
      DELETE: jest.fn(),
    });
    expect(await calls.updateProfile(7, { bio: 'Reading', intention: 'friends' })).toEqual(profile);
    expect(PATCH).toHaveBeenCalledWith('/v1/me/profile', {
      params: { header: { 'if-match': '"7"' } },
      body: { bio: 'Reading', intention: 'friends' },
    });
    await calls.setNickname('Adaeze');
    expect(PUT).toHaveBeenCalledWith('/v1/me/nickname', { body: { nickname: 'Adaeze' } });
  });

  test('PM2 calls: make main, delete, restore, review (P-0670)', async () => {
    const one = slot({});
    const PUT = jest.fn().mockResolvedValue({ data: { media: [one] } });
    const DELETE = jest
      .fn()
      .mockResolvedValue({ data: { undo_until: '2026-12-18T10:00:10.000Z' } });
    const POST = jest
      .fn()
      .mockResolvedValueOnce({ data: { media_id: one.media_id, slot: one } })
      .mockResolvedValueOnce({ data: { case_id: '0190f0f0-0000-7000-8000-0000000000e1' } });
    const calls = createProfileCalls({ GET: jest.fn(), PATCH: jest.fn(), PUT, POST, DELETE });
    const id = one.media_id;
    expect(await calls.makeMain(id)).toEqual([one]);
    expect(PUT).toHaveBeenCalledWith('/v1/me/media/main', { body: { media_id: id } });
    expect(await calls.remove(id)).toBe('2026-12-18T10:00:10.000Z');
    expect(DELETE).toHaveBeenCalledWith('/v1/me/media/{id}', { params: { path: { id } } });
    await calls.restore(id);
    expect(POST).toHaveBeenCalledWith('/v1/me/media/{id}/restore', { params: { path: { id } } });
    await calls.requestReview(id);
    expect(POST).toHaveBeenLastCalledWith('/v1/media/{id}/review-request', {
      params: { path: { id } },
    });
  });

  test('the face status: not_required reads as not yet verified (P-0671)', () => {
    expect(
      (['match', 'not_required', 'no_match', 'manual_review', 'pending'] as const).map((face) =>
        faceStatus(slot({ face_match: face })),
      ),
    ).toEqual(['verified', 'notYetVerified', 'noMatch', 'inReview', 'checking']);
  });

  test('reading again while a file is checked: from 3 s to 30 s by elapsed time, for 5 minutes', () => {
    const checking = [slot({ status: 'processing' })];
    expect(checkingInterval([slot({})], null, 0)).toBe(false);
    expect(checkingInterval(checking, null, 0)).toBe(3000);
    expect(checkingInterval(checking, 0, 4000)).toBe(3000);
    expect(checkingInterval(checking, 0, 20_000)).toBe(10_000);
    expect(checkingInterval(checking, 0, 4 * 60_000)).toBe(30_000);
    expect(checkingInterval(checking, 0, 5 * 60_000)).toBe(false);
    // The same answer however often it is asked.
    expect(checkingInterval(checking, 0, 20_000)).toBe(10_000);
  });

  test('a day reads as day and month', () => {
    expect(dayOf('2027-01-09T10:00:00.000Z', 'en')).toBe('9 January');
  });
});
