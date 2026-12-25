import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { answerCatalogues, reasonRequest } from './support/catalogues';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A24 `/engagement/catalogues/*` (MOD-02-ADM-03a, -03b), boards A24d and A24e: seven
// catalogues, each row turned off rather than deleted, saved with a reason and the `ETag` read.
// A report reason's handling, and a new reason, go to a second admin (202). The fake answers as the API does (`support/catalogues.ts`).
const ALL = ['catalogues.manage', 'i18n.manage'];
const ABUSE = [...ALL, 'abuse_rules.manage'];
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
    // Each language opens its translation page (A25e, GAP-MOD02-131).
    await expect(labels.getByRole('link', { name: 'Pidgin' })).toHaveAttribute(
      'href',
      '/comms/translations/prompt.perfect_sunday?locale=pcm',
    );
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

  test('a vibe offers the 14 categories of vibe_tags_category_check, in order, with their words (GAP-MOD02-11)', async ({
    page,
  }) => {
    await open(page, '/engagement/catalogues/vibes/new');
    const options = page.getByTestId('catalogues.field-category').locator('option');
    await expect(options).toHaveCount(14);
    expect(
      await options.evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value)),
    ).toEqual([
      'interest',
      'lifestyle',
      'music',
      'food',
      'faith',
      'sport',
      'culture',
      'going_out',
      'travel',
      'fitness',
      'career',
      'pets',
      'home',
      'other',
    ]);
    await expect(options).toHaveText([
      'Interests',
      'Lifestyle',
      'Music',
      'Food',
      'Faith',
      'Sport',
      'Culture',
      'Going out',
      'Travel',
      'Fitness',
      'Career',
      'Pets',
      'Home',
      'Other',
    ]);
  });

  test('a key already used is refused with its own message', async ({ page }) => {
    await open(page, '/engagement/catalogues/vibes/new');
    await page.getByRole('textbox', { name: 'Slug', exact: true }).fill('afrobeats');
    await page.getByLabel('Reason').fill(REASON);
    await page.getByRole('button', { name: 'Add vibe tag' }).click();
    await expect(page.getByTestId('catalogues.refused')).toContainText('That key is already used.');
  });

  test('an unknown catalogue or row says so', async ({ page }) => {
    await open(page, '/engagement/catalogues/zodiac');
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

test.describe('languages and report reasons (MOD-02-ADM-03b)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('languages: used as, the native name when there is no English, native and aliases', async ({
    page,
  }) => {
    await open(page, '/engagement/catalogues/languages');
    await expect(table(page).getByRole('columnheader', { name: 'Used as' })).toBeVisible();
    await expect(table(page).getByRole('columnheader', { name: 'Code' })).toBeVisible();
    const yo = table(page).getByRole('row').filter({ hasText: 'lang.yo' });
    await expect(yo).toContainText('Yorùbá');
    await expect(yo).toContainText('Yorùbá · Yoruba');
    await expect(yo).toContainText('Profile only');
    await expect(table(page).getByRole('row').filter({ hasText: 'lang.en' })).toContainText(
      'App language',
    );
  });

  test("a language's code, name and app-language switch are read-only; the rest saves at once", async ({
    page,
  }) => {
    const { console } = await open(page, '/engagement/catalogues/languages/yo');
    await expect(page.getByTestId('catalogues.key')).toHaveText('yo');
    await expect(page.getByTestId('catalogues.native')).toHaveText('Yorùbá');
    await expect(page.getByTestId('catalogues.app-language')).toContainText('No');
    await expect(page.getByTestId('catalogues.field-label-key')).toHaveCount(0);
    await page.getByTestId('catalogues.field-aliases').fill('Yoruba, Yooba');
    await page.getByTestId('catalogues.field-popularity').fill('85');
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByRole('button', { name: 'Save language' }).click();
    await expect(page).toHaveURL(/\/engagement\/catalogues\/languages$/);
    const [write] = writes(console, 'PATCH');
    expect(write?.path).toBe('/admin/v1/catalogues/languages/yo');
    expect(write?.body).toEqual({ aliases: ['Yoruba', 'Yooba'], popularity: 85, reason: REASON });
  });

  test('P-1016: A8 an app language says it is changed under Markets and offers no Save', async ({
    page,
  }) => {
    const { console } = await open(page, '/engagement/catalogues/languages/en');
    await expect(page.getByTestId('catalogues.key')).toHaveText('en');
    const notice = page.getByTestId('catalogues.app_locale');
    await expect(notice).toContainText('An app language is changed under Markets');
    await expect(notice.getByRole('link', { name: 'Open Markets' })).toHaveAttribute(
      'href',
      '/platform/markets',
    );
    await expect(page.getByTestId('catalogues.save')).toHaveCount(0);
    await expect(editor(page).getByRole('button', { name: 'Save language' })).toHaveCount(0);
    // A language that is not an app language keeps its Save, and no notice.
    await page.goto('/engagement/catalogues/languages/yo');
    await expect(page.getByTestId('catalogues.key')).toHaveText('yo');
    await expect(page.getByTestId('catalogues.save')).toBeVisible();
    await expect(page.getByTestId('catalogues.app_locale')).toHaveCount(0);
    expect(writes(console, 'PATCH')).toEqual([]);
  });

  test('adds a language with its code, name key and native name', async ({ page }) => {
    const { console } = await open(page, '/engagement/catalogues/languages/new');
    await page.getByRole('textbox', { name: 'Code', exact: true }).fill('pt-BR');
    await expect(page.getByTestId('catalogues.field-label-key')).toHaveValue('lang.pt_br');
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByRole('button', { name: 'Add language' }).click();
    await expect(page.getByText('Give the native name.').first()).toBeVisible();
    await page.getByTestId('catalogues.field-native').fill('Português');
    await page.getByRole('button', { name: 'Add language' }).click();
    await expect(page).toHaveURL(/\/engagement\/catalogues\/languages$/);
    expect(writes(console, 'POST')[0]?.body).toEqual({
      code: 'pt-BR',
      name_key: 'lang.pt_br',
      native_name: 'Português',
      aliases: [],
      popularity: 0,
      reason: REASON,
    });
  });

  test('report reasons: severity and response time, and requests waiting', async ({ page }) => {
    await open(
      page,
      '/engagement/catalogues/report-reasons',
      { permissions: ABUSE },
      {
        requests: [reasonRequest()],
      },
    );
    await expect(
      table(page).getByRole('columnheader', { name: 'Severity · response time' }),
    ).toBeVisible();
    await expect(table(page).getByRole('row').filter({ hasText: 'report.harass' })).toContainText(
      '5 · human within 1 h',
    );
    await expect(table(page).getByRole('row').filter({ hasText: 'report.spam' })).toContainText(
      '2 · 24 h',
    );
    await expect(page.getByTestId('flags.pending')).toBeVisible();
    await expect(page.getByTestId('catalogues.add')).toBeVisible();
  });

  test('a handling change is sent for approval in minutes and waits', async ({ page }) => {
    const { console } = await open(page, '/engagement/catalogues/report-reasons/spam', {
      permissions: ABUSE,
    });
    await expect(page.getByRole('button', { name: 'Save report reason' })).toBeVisible();
    await page.getByTestId('catalogues.field-hours').fill('12');
    await expect(page.getByText('Was 24 h.')).toBeVisible();
    await page.getByTestId('catalogues.field-human').check();
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send for approval' })).toBeDisabled();
    await expect(page.getByText('Already sent · waiting for a second admin')).toBeVisible();
    expect(writes(console, 'PATCH')[0]?.body).toEqual({
      sla_minutes: 720,
      human_within_1h: true,
      reason: REASON,
    });
  });

  test('handling mixed with other changes is refused before sending', async ({ page }) => {
    const { console } = await open(page, '/engagement/catalogues/report-reasons/spam', {
      permissions: ABUSE,
    });
    await page.getByTestId('catalogues.field-severity').fill('3');
    await page.getByRole('button', { name: 'Off', exact: true }).click();
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('catalogues.refused')).toContainText(
      'Send severity and response time on their own',
    );
    expect(writes(console, 'PATCH')).toEqual([]);
  });

  test('without abuse rules the handling is read-only; turning off saves at once', async ({
    page,
  }) => {
    const { console } = await open(
      page,
      '/engagement/catalogues/report-reasons/spam',
      {},
      {
        requests: [reasonRequest()],
      },
    );
    await expect(page.getByTestId('flags.pending')).toBeVisible();
    await expect(page.getByTestId('catalogues.field-hours')).toHaveCount(0);
    await expect(page.getByTestId('catalogues.handling')).toContainText(
      'Changing how a reason is handled needs the abuse rules permission.',
    );
    await expect(page.getByTestId('catalogues.handling')).toContainText('24 h');
    await page.getByRole('button', { name: 'Off', exact: true }).click();
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByRole('button', { name: 'Save report reason' }).click();
    await expect(page).toHaveURL(/\/engagement\/catalogues\/report-reasons$/);
    expect(writes(console, 'PATCH')[0]?.body).toEqual({ is_active: false, reason: REASON });
    await expect(page.getByTestId('catalogues.add')).toHaveCount(0);
  });

  test('a direct visit to add a report reason needs abuse rules', async ({ page }) => {
    const { console } = await open(page, '/engagement/catalogues/report-reasons/new');
    await expect(
      page.getByText("You don't have permission to do this. Ask an admin for access."),
    ).toBeVisible();
    await expect(editor(page)).toHaveCount(0);
    expect(writes(console, 'POST')).toEqual([]);
  });

  test('a new report reason is a request, sorted after the last', async ({ page }) => {
    const { console } = await open(page, '/engagement/catalogues/report-reasons/new', {
      permissions: ABUSE,
    });
    await page.getByRole('textbox', { name: 'Key', exact: true }).fill('money');
    await expect(page.getByTestId('catalogues.field-label-key')).toHaveValue('report.money');
    await page.getByTestId('catalogues.field-severity').fill('4');
    await page.getByTestId('catalogues.field-hours').fill('2');
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(writes(console, 'POST')[0]?.body).toEqual({
      key: 'money',
      label_key: 'report.money',
      severity: 4,
      sla_minutes: 120,
      human_within_1h: false,
      sort: 30,
      reason: REASON,
    });
  });

  test('has no axe violations: languages list, report-reason form', async ({ page }) => {
    await open(page, '/engagement/catalogues/languages', { permissions: ABUSE });
    expect(await violations(page)).toEqual([]);
    await page.goto('/engagement/catalogues/report-reasons/spam');
    await expect(editor(page)).toBeVisible();
    await page.getByTestId('catalogues.field-hours').fill('12');
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('P-1021 (X8): a 422 on a catalogue row', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('P-1021: X8 (a) a create refused by the API names the field and keeps the form', async ({
    page,
  }) => {
    const { console } = await open(page, '/engagement/catalogues/languages/new');
    console.answer('POST /admin/v1/catalogues/languages', () =>
      problem(422, 'validation', {
        errors: [{ path: 'native_name', code: 'contact_details', message: 'English' }],
      }),
    );
    await page.getByRole('textbox', { name: 'Code', exact: true }).fill('pt-BR');
    await page.getByTestId('catalogues.field-native').fill('Português');
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByRole('button', { name: 'Add language' }).click();
    await expect(page.getByTestId('catalogues.field-native')).toHaveAccessibleDescription(
      /Remove contact details from Native name\./,
    );
    await expect(page.getByTestId('rbac.error-summary')).toContainText(
      'Remove contact details from Native name.',
    );
    await expect(page).toHaveURL(/\/engagement\/catalogues\/languages\/new$/);
    await expect(page.getByTestId('catalogues.field-native')).toHaveValue('Português');
    await expect(page.getByTestId('rbac.reason')).toHaveValue(REASON);
    // Changing the field puts the API's sentence away.
    await page.getByTestId('catalogues.field-native').fill('Portugues');
    await expect(page.getByTestId('catalogues.field-native')).not.toHaveAccessibleDescription(
      /contact details/,
    );
  });

  test('P-1021: X8 (a) a change refused by the API names the field and keeps the form', async ({
    page,
  }) => {
    const { console } = await open(page, '/engagement/catalogues/industries/9');
    console.answer('PATCH /admin/v1/catalogues/industries/{id}', () =>
      problem(422, 'validation', {
        errors: [{ path: 'aliases', code: 'not_allowed', message: 'English' }],
      }),
    );
    await page.getByLabel('Aliases').fill('media, film');
    await page.getByLabel('Reason').fill(REASON);
    await page.getByRole('button', { name: 'Save industry' }).click();
    await expect(page.getByLabel('Aliases')).toHaveAccessibleDescription(
      /That choice for Aliases isn.t available\. Pick another\./,
    );
    await expect(page).toHaveURL(/\/engagement\/catalogues\/industries\/9$/);
    await expect(page.getByLabel('Aliases')).toHaveValue('media, film');
    await expect(page.getByLabel('Reason')).toHaveValue(REASON);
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
