import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerWebhooks } from './support/ops';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/webhooks` (MOD-02-ADM-02b), board A31i: the API's 24-hour webhook
// health, read-only. The fake answers as the API does (`support/ops.ts`).

const open = async (
  page: Page,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerWebhooks>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ['network.read'], ...initial });
  answerWebhooks(console, options);
  await page.goto('/platform/webhooks');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

test.describe('webhooks (A31i)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('tiles and providers, busiest first; nothing to change', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Webhooks');
    const tiles = page.getByTestId('webhooks.tiles');
    await expect(tiles).toContainText('Received');
    await expect(tiles).toContainText('12,179');
    await expect(tiles).toContainText('Termii 2 · Flutterwave 1 · Resend 1');
    await expect(tiles).toContainText('all processed');
    const table = page.getByTestId('webhooks.table');
    await expect(table).toContainText('4 providers · last 24 hours');
    await expect(table.getByRole('row').nth(1)).toContainText('Termii');
    await expect(table.getByRole('row').nth(1)).toContainText('6,120');
    await expect(table).toContainText('Store subscriptions');
    await expect(table).toContainText('None waiting');
    await expect(page.getByTestId('webhooks.backlog')).toHaveCount(0);
    // GAP-MOD02-89: no Billing links until A19 is built.
    await expect(page.getByRole('link', { name: /Billing/ })).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('button')).toHaveCount(0);
  });

  test('a backlog shows its age, not a count (GAP-MOD02-87, -88)', async ({ page }) => {
    await open(page, {}, { backlog: true });
    await expect(page.getByTestId('webhooks.backlog')).toContainText(
      'RevenueCat messages are waiting.',
    );
    await expect(page.getByTestId('webhooks.backlog')).toContainText('14 min ago');
    await expect(page.getByTestId('webhooks.tiles')).toContainText('14 min');
  });

  test('without network.read the page is refused', async ({ page }) => {
    await open(page, { permissions: ['config.vendors'] });
    await expect(page.getByTestId('webhooks.table')).toHaveCount(0);
  });

  test('has no axe violations in light and dark', async ({ page }) => {
    await open(page, {}, { backlog: true });
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});
