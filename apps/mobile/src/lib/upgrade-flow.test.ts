import { flowOf, followingStep, stepHref } from './upgrade-flow';
import type { UpgradeView } from './upgrade';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// MOD-04-MOB-04 (P-0924): where each flow step lives and which comes next.
const view = (steps: UpgradeView['steps']): UpgradeView => ({
  plan: 'premium',
  held: false,
  steps,
  next: steps.find((step) => !step.done)?.step ?? null,
  pending_action: null,
  media_limits: { photos: 6, clips: 3 },
});

test('each step opens its screen in the flow; payment has none', () => {
  expect(stepHref('premium', 'lifestyle')).toBe('/upgrade/lifestyle?flow=premium');
  expect(stepHref('premium', 'career')).toBe('/upgrade/career?flow=premium');
  expect(stepHref('premium', 'preferences')).toBe('/upgrade/preferences?flow=premium');
  expect(stepHref('gold', 'media')).toBe('/upgrade/media?plan=gold&flow=gold');
  expect(stepHref('gold', 'international')).toBe('/upgrade/international?flow=gold');
  expect(stepHref('gold', 'safety_briefing')).toBe('/upgrade/safety-briefing?flow=gold');
  expect(stepHref('premium', 'pay')).toBeNull();
});

test('the next step is the first one after this that is not done; a skipped one is not revisited', () => {
  const flow = view([
    { step: 'lifestyle', done: false },
    { step: 'career', done: true },
    { step: 'preferences', done: false },
    { step: 'media', done: false },
    { step: 'pay', done: false },
  ]);
  expect(followingStep(flow, 'lifestyle')).toBe('preferences');
  expect(followingStep(flow, 'media')).toBe('pay');
  expect(followingStep(flow, 'pay')).toBeNull();
  expect(followingStep(undefined, 'lifestyle')).toBeNull();
});

test('a flow is Premium or Gold, nothing else', () => {
  expect(flowOf('premium')).toBe('premium');
  expect(flowOf('gold')).toBe('gold');
  expect(flowOf('free')).toBeNull();
  expect(flowOf(undefined)).toBeNull();
  expect(flowOf(['gold'])).toBeNull();
});
