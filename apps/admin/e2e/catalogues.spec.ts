import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { answerCatalogues } from './support/catalogues';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A24 `/engagement/catalogues/*` (MOD-02-ADM-03a), boards A24d and A24e: five
// catalogues, each row turned off rather than deleted, saved at once with a reason and the
// `ETag` read. The fake answers as the API does (`support/catalogues.ts`).
const ALL = ['catalogues.manage', 'i18n.manage'];
const REASON = 'Clearer wording for members.';

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerCatalogues>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  const fake = answerCatalogues(console, options);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, fake };
};
const table = (page: Page) => page.getByTestId('catalogues.table');
const editor = (page: Page) => page.getByTestId('catalogues.editor');
const writes = (console: Awaited<ReturnType<typeof open>>['console'], method: string) =>
  console.state.calls.filter(
    (call) => call.method === method && call.path.startsWith('/admin/v1/catalogues/'),
  );

test.describe('catalogues (A24d, A24e)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('opens on Prompts: English, key, answer as and status; no usage or delete', async ({
    page,
  }) => {
    await open(page, '/engagement/catalogues');
    await expect(page).toHaveURL(/\/engagement\/catalogues\/prompts$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Catalogues');
    await expect(page.getByRole('link', { name: 'Prompts', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(table(page)).toContainText('3 rows · Prompts');
    await expect(table(page)).toContainText('Showing 1–3 of 3 · one page');
    // The API's English, as the admin may read translations (GAP-MOD02-98).
    await expect(table(page).getByRole('row').nth(1)).toContainText('My perfect Sunday (API)');
    await expect(table(page).getByRole('row').nth(1)).toContainText('Text or voice');
    await expect(table(page).getByRole('row').nth(2)).toContainText('Text only');
    await expect(table(page).getByRole('row').nth(3)).toContainText('No English yet');
    await expect(table(page).getByRole('row').nth(3)).toContainText('Off');
    await expect(page.getByText(/Used by/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Delete/ })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Tuning|Spotlight/ })).toHaveCount(0);
  });

  test("without translations it shows the console's own English", async ({ page }) => {
    await open(page, '/engagement/catalogues/prompts', { permissions: ['catalogues.manage'] });
    await expect(table(page).getByRole('row').nth(1)).toContainText('My perfect Sunday…');
  });

  test('each kind has its own third column; options in their set order', async ({ page }) => {
    await open(page, '/engagement/catalogues/effects');
    await expect(table(page)).toContainText('Premium and up · Plays once');
    await expect(table(page)).toContainText('Gold only · Plays once');
    await page.getByRole('link', { name: 'Vibe tags', exact: true }).click();
    await expect(table(page)).toContainText('Music · 100');
    await page.getByRole('link', { name: 'Option sets', exact: true }).click();
    await expect(table(page).getByRole('row').nth(1)).toContainText('Halal');
    await expect(table(page).getByRole('row').nth(1)).toContainText('Diet · In profile');
    await expect(table(page).getByRole('row').nth(2)).toContainText(
      'Drinking · In profile · In preferences',
    );
    await expect(page.getByText('Option-set structure is fixed')).toBeVisible();
    await page.getByRole('link', { name: 'Industries', exact: true }).click();
    await expect(table(page)).toContainText('Creative & media');
    await expect(table(page).getByRole('columnheader')).toHaveCount(3);
  });

  test('changes a prompt with a reason and the ETag; nothing else is sent', async ({ page }) => {
    const { console } = await open(page, '/engagement/catalogues/prompts/1');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit prompt');
    await expect(page.getByTestId('catalogues.key')).toHaveText('perfect_sunday');
    const labels = page.getByTestId('catalogues.labels');
    await expect(labels).toContainText('Pidgin');
    await expect(labels).toContainText('My best Sunday na…');
    await expect(labels).toContainText('Draft');
    await expect(page.getByTestId('catalogues.where')).toContainText('Prompt picker');
    await expect(editor(page)).not.toContainText('20 seconds');
    await page.getByRole('button', { name: 'Save prompt' }).click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText('Give a reason');
    await page.getByLabel('Reason').fill(REASON);
    await page.getByRole('button', { name: 'Save prompt' }).click();
    await expect(page.getByTestId('catalogues.refused')).toContainText('Nothing has changed');
    expect(writes(console, 'PATCH')).toHaveLength(0);
    await page.getByRole('button', { name: 'Text only' }).click();
    await page.getByRole('button', { name: 'Off' }).click();
    await page.getByRole('button', { name: 'Save prompt' }).click();
    await expect(page).toHaveURL(/\/engagement\/catalogues\/prompts$/);
    await expect(page.getByText('My perfect Sunday (API) saved · reason logged')).toBeVisible();
    const [sent] = writes(console, 'PATCH');
    expect(sent?.path).toBe('/admin/v1/catalogues/prompts/1');
    expect(sent?.ifMatch).toBe('"0123456789abcdef"');
    expect(sent?.idempotencyKey).toBeTruthy();
    expect(sent?.body).toEqual({ is_active: false, allows_voice: false, reason: REASON });
  });

  test('a row changed meanwhile is refused; "Load the latest" keeps the reason', async ({
    page,
  }) => {
    const { console, fake } = await open(page, '/engagement/catalogues/industries/9');
    await page.getByLabel('Aliases').fill('media, film');
    await page.getByLabel('Reason').fill(REASON);
    fake.changeElsewhere();
    await page.getByRole('button', { name: 'Save industry' }).click();
    await expect(page.getByTestId('catalogues.stale')).toContainText(
      'Someone changed this since you opened it',
    );
    await page.getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('catalogues.stale')).toHaveCount(0);
    await expect(page.getByLabel('Reason')).toHaveValue(REASON);
    await expect(page.getByLabel('Aliases')).toHaveValue('media');
    await page.getByLabel('Aliases').fill('media, film');
    await page.getByRole('button', { name: 'Save industry' }).click();
    await expect(page).toHaveURL(/\/engagement\/catalogues\/industries$/);
    const sent = writes(console, 'PATCH');
    expect(sent.map((call) => call.ifMatch)).toEqual(['"0123456789abcdef"', '"fedcba9876543210"']);
    expect(sent[1]?.body).toEqual({ aliases: ['media', 'film'], reason: REASON });
  });

  test('effects: Premium and Gold only, the Free roles shown but not offered', async ({ page }) => {
    const { console } = await open(page, '/engagement/catalogues/effects/confetti');
    const who = page.getByTestId('catalogues.field-who');
    await expect(who.getByRole('radio', { name: 'Free', exact: true })).toBeDisabled();
    await expect(who.getByRole('radio', { name: 'Free with Black Badge' })).toBeDisabled();
    await expect(who.getByRole('radio', { name: 'Premium and up' })).toBeChecked();
    await expect(editor(page)).toContainText('Plays once');
    await who.getByRole('radio', { name: 'Gold only' }).check();
    await page.getByLabel('Reason').fill(REASON);
    await page.getByRole('button', { name: 'Save message effect' }).click();
    await expect(page).toHaveURL(/\/engagement\/catalogues\/effects$/);
    expect(writes(console, 'PATCH')[0]?.body).toEqual({ min_role: 'SUPER', reason: REASON });
    expect(writes(console, 'PATCH')[0]?.path).toBe('/admin/v1/catalogues/effects/confetti');
  });

  test('adds an option in a set, after its last row; the label key follows the key', async ({
    page,
  }) => {
    const { console } = await open(page, '/engagement/catalogues/options');
    await page.getByRole('link', { name: 'Add option' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Add option');
    await page.getByRole('button', { name: 'Add option' }).click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toContainText('Choose the set');
    await expect(summary).toContainText('lower-case letters, digits or underscores');
    await page.getByRole('combobox', { name: 'Option set' }).selectOption('drink');
    await page.getByRole('textbox', { name: 'Key', exact: true }).fill('rarely');
    await expect(page.getByRole('textbox', { name: 'Label key' })).toHaveValue('opt.drink.rarely');
    await expect(page.getByTestId('catalogues.where')).toContainText('The Drinking question');
    await page.getByLabel('Reason').fill(REASON);
    await page.getByRole('button', { name: 'Add option' }).click();
    await expect(page).toHaveURL(/\/engagement\/catalogues\/options$/);
    expect(
      console.state.calls.find(
        (call) => call.method === 'POST' && call.path === '/admin/v1/catalogues/options',
      )?.body,
    ).toEqual({
      set_key: 'drink',
      key: 'rarely',
      label_key: 'opt.drink.rarely',
      sort: 30,
      is_prefer_not_to_say: false,
      reason: REASON,
    });
  });

  test('a key already used is refused with its own message', async ({ page }) => {
    await open(page, '/engagement/catalogues/vibes/new');
    await page.getByRole('textbox', { name: 'Slug', exact: true }).fill('afrobeats');
    await page.getByLabel('Reason').fill(REASON);
    await page.getByRole('button', { name: 'Add vibe tag' }).click();
    await expect(page.getByTestId('catalogues.refused')).toContainText('That key is already used.');
  });

  test('an unknown catalogue or row says so', async ({ page }) => {
    await open(page, '/engagement/catalogues/languages');
    await expect(page.getByText('There is no such catalogue.')).toBeVisible();
    await page.goto('/engagement/catalogues/prompts/42');
    await expect(page.getByText('There is no such row in this catalogue.')).toBeVisible();
  });

  test('without catalogues.manage the list is refused', async ({ page }) => {
    await open(page, '/engagement/catalogues/prompts', { permissions: ['i18n.manage'] });
    await expect(table(page)).toHaveCount(0);
    await expect(page.getByTestId('catalogues.add')).toHaveCount(0);
  });

  test('has no axe violations in light and dark, list and form', async ({ page }) => {
    await open(page, '/engagement/catalogues/prompts');
    expect(await violations(page)).toEqual([]);
    await page.goto('/engagement/catalogues/effects/confetti');
    await expect(editor(page)).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('catalogues on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('lists the rows without adding or changing', async ({ page }) => {
    await open(page, '/engagement/catalogues/prompts');
    await expect(table(page)).toBeVisible();
    await expect(page.getByTestId('catalogues.add')).toHaveCount(0);
    await expect(page.getByText('Adding and changing rows needs a larger screen.')).toBeVisible();
  });
});
