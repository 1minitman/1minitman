import { palette } from '@1minitman/tokens';
import { createPlansCalls } from './plans';

// P-1341 part 2: `GET /v1/plans`, read for the pay step.
test('reads the plans and refuses an answer that is not a plan list', async () => {
  const list = {
    plans: [
      {
        code: 'premium',
        rank: 1,
        name_key: 'plan.premium',
        tagline_key: null,
        key_perk_keys: [],
        tier_colour: { light: palette.ink, dark: palette.paper },
        prices: [
          {
            provider: 'app_store',
            amount_usd_cents: 999,
            currency: 'USD',
            interval: 'month',
            trial_days: 0,
          },
        ],
      },
    ],
  };
  const GET = jest.fn(async () => ({ data: list }));
  await expect(createPlansCalls({ GET }).list()).resolves.toEqual(list);
  expect(GET).toHaveBeenCalledWith('/v1/plans');
  await expect(
    createPlansCalls({ GET: async () => ({ data: { plans: 'no' } }) }).list(),
  ).rejects.toThrow();
});
