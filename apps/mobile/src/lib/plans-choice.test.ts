import { canChoose, onward, preselected } from './plans-choice';
import type { UpgradeView } from './upgrade';

// D15's choices (MOD-10-MOB-01, P-1434).
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
const view = (steps: { step: string; done: boolean }[]) => ({ steps }) as unknown as UpgradeView;

describe('canChoose and preselected', () => {
  test('only a plan above the one held can be chosen', () => {
    expect(canChoose('premium', 'free')).toBe(true);
    expect(canChoose('premium', 'premium')).toBe(false);
    expect(canChoose('gold', 'premium')).toBe(true);
    expect(canChoose('premium', 'gold')).toBe(false);
  });

  test('the trigger names the plan when it can still be chosen, else the next one up', () => {
    expect(preselected('gold', 'free')).toBe('gold');
    expect(preselected('premium', 'premium')).toBe('gold');
    expect(preselected(undefined, 'free')).toBe('premium');
    expect(preselected('diamond', 'free')).toBe('premium');
    expect(preselected(['gold'], 'free')).toBe('premium');
    expect(preselected('gold', 'gold')).toBeNull();
  });
});

describe('onward', () => {
  test('the first step not done', () => {
    expect(
      onward(
        'premium',
        view([
          { step: 'lifestyle', done: true },
          { step: 'career', done: false },
          { step: 'pay', done: false },
        ]),
        true,
        null,
      ),
    ).toEqual({ kind: 'step', href: '/upgrade/career?flow=premium' });
  });

  test('only pay left: P5/GD5 with the store, else the web app, else unavailable', () => {
    const payOnly = view([
      { step: 'lifestyle', done: true },
      { step: 'pay', done: false },
    ]);
    expect(onward('gold', payOnly, true, 'https://pay.example.test')).toEqual({
      kind: 'pay',
      href: '/upgrade/pay?plan=gold',
    });
    expect(onward('gold', payOnly, false, 'https://pay.example.test')).toEqual({
      kind: 'web',
      url: 'https://pay.example.test',
    });
    expect(onward('gold', payOnly, false, null)).toEqual({ kind: 'unavailable' });
  });
});
