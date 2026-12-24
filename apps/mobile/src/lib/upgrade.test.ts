import {
  allCardsViewed,
  createUpgradeCalls,
  internationalOpen,
  planGained,
  replayOf,
  SAFETY_BRIEFING_VERSION,
  showsBriefingRow,
  type PendingActionSummary,
  type UpgradeView,
} from './upgrade';

// MOD-10-MOB-02 (P-0915): the rules P6, GD6 and GD3 rest on.
const AT = '2026-12-23T10:00:00.000Z';
const TARGET = '0190f0f0-0000-7000-8000-0000000000b1';
const action = (extra: Partial<PendingActionSummary>): PendingActionSummary => ({
  kind: 'open_chat',
  gate: 'premium',
  target_user_id: TARGET,
  target_ref: null,
  created_at: AT,
  expires_at: AT,
  ...extra,
});
const view = (extra: Partial<UpgradeView> = {}): UpgradeView => ({
  plan: 'premium',
  held: true,
  steps: [],
  next: null,
  pending_action: null,
  // P-0926: the plan's photo and clip slots (Premium as seeded).
  media_limits: { photos: 6, clips: 3 },
  ...extra,
});

test('the calls: the flow by plan, and the briefing with the viewed cards and the app version', async () => {
  const client = {
    GET: jest.fn().mockResolvedValue({ data: view() }),
    POST: jest.fn().mockResolvedValue({
      data: {
        briefing_version: 1,
        cards_viewed: [1, 2, 3, 4],
        acknowledged_at: AT,
        expires_at: '2027-06-23T10:00:00.000Z',
      },
    }),
  };
  const calls = createUpgradeCalls(client);
  await calls.view('gold');
  expect(client.GET).toHaveBeenCalledWith('/v1/upgrade', { params: { query: { plan: 'gold' } } });
  const ack = await calls.acknowledgeBriefing([1, 2, 3, 4]);
  expect(client.POST).toHaveBeenCalledWith('/v1/me/safety-briefing/ack', {
    body: { cards_viewed: [1, 2, 3, 4], briefing_version: 1 },
  });
  expect(SAFETY_BRIEFING_VERSION).toBe(1);
  expect(ack.expires_at).toBe('2027-06-23T10:00:00.000Z');
});

test('a plan gained is a rise to Premium or Gold, never the first reading or a step down', () => {
  expect(planGained('free', 'premium')).toBe('premium');
  expect(planGained('free', 'gold')).toBe('gold');
  expect(planGained('premium', 'gold')).toBe('gold');
  expect(planGained(null, 'gold')).toBeNull();
  expect(planGained('gold', 'gold')).toBeNull();
  expect(planGained('gold', 'premium')).toBeNull();
  expect(planGained('premium', 'free')).toBeNull();
  expect(planGained('premium', null)).toBeNull();
});

test('each delivered action is performed as its kind says', () => {
  expect(replayOf(null)).toBeNull();
  expect(replayOf(action({ kind: 'open_chat' }))).toEqual({ kind: 'chat', userId: TARGET });
  expect(replayOf(action({ kind: 'keep_talking' }))).toEqual({ kind: 'chat', userId: TARGET });
  expect(replayOf(action({ kind: 'open_profile' }))).toEqual({ kind: 'profile', userId: TARGET });
  expect(replayOf(action({ kind: 'like' }))).toEqual({
    kind: 'react',
    userId: TARGET,
    reaction: 'like',
  });
  expect(replayOf(action({ kind: 'somewhat' }))).toEqual({
    kind: 'react',
    userId: TARGET,
    reaction: 'somewhat',
  });
  expect(replayOf(action({ kind: 'direct_spec', gate: 'gold' }))).toEqual({
    kind: 'directSpec',
    userId: TARGET,
  });
  expect(
    replayOf(action({ kind: 'go_international', gate: 'gold', target_user_id: null })),
  ).toEqual({ kind: 'international' });
  // A member-naming kind with no member is not performed.
  expect(replayOf(action({ kind: 'open_chat', target_user_id: null }))).toBeNull();
});

test("GD3's tick unlocks only once all four cards are viewed", () => {
  expect(allCardsViewed(new Set())).toBe(false);
  expect(allCardsViewed(new Set([1, 2, 3]))).toBe(false);
  expect(allCardsViewed(new Set([4, 3, 2, 1]))).toBe(true);
});

test("D17's briefing row: a Gold member, or a Gold flow that lists the briefing", () => {
  const flow = (steps: UpgradeView['steps']) => view({ plan: 'gold', held: false, steps });
  expect(showsBriefingRow('gold', undefined)).toBe(true);
  expect(showsBriefingRow('free', undefined)).toBe(false);
  expect(showsBriefingRow('premium', flow([{ step: 'safety_briefing', done: true }]))).toBe(true);
  expect(showsBriefingRow('free', flow([{ step: 'pay', done: false }]))).toBe(false);
});

test('international has somewhere to go only with two open countries (GD6)', () => {
  const country = (allows_international: boolean, is_launch_market: boolean) => ({
    allows_international,
    is_launch_market,
  });
  expect(internationalOpen(null)).toBe(false);
  // At launch: Nigeria alone (OD-09).
  expect(internationalOpen([country(true, true), country(false, true)])).toBe(false);
  // A country that takes international members but is not a launch market is "Opening soon".
  expect(internationalOpen([country(true, true), country(true, false)])).toBe(false);
  expect(internationalOpen([country(true, true), country(true, true)])).toBe(true);
});
