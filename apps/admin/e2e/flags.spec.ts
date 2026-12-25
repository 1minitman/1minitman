import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import {
  FLAG_REQUEST_ACCEPTED,
  MEMBER_ID,
  answerFlags,
  etagOf,
  flagRequest,
} from './support/flags';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A31, flags (MOD-02-ADM-01a): the list (A31a), the editor (A31b) and the phone list
// (A31k). A change is a request a second admin approves (202); turning an enabled kill switch off
// is done at once (200). The fake answers as the API does (`support/flags.ts`).
const ALL = ['config.flags', 'admins.read', 'approvals.read', 'audit.read'];

/** The page, the fake API, and the fake's flags (a test may change one behind the page). */
const openWithFlags = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerFlags>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  const fake = answerFlags(console, options);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, fake };
};
const open = async (...args: Parameters<typeof openWithFlags>) =>
  (await openWithFlags(...args)).console;
const rows = (page: Page) => page.getByTestId('flags.table').locator('tbody tr');
const dialog = (page: Page) => page.getByRole('alertdialog');
const ifMatches = (console: Awaited<ReturnType<typeof open>>, method: string) =>
  console.state.calls
    .filter((call) => call.method === method && call.path.includes('/config/flags/'))
    .map((call) => call.ifMatch);

test.describe('flags list (A31a)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('lists every flag A to Z with its state, share, rules, type and last change', async ({
    page,
  }) => {
    await open(page, '/platform/flags');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Flags');
    await expect(rows(page).locator('td:first-child, th:first-child')).toHaveCount(5);
    const keys = await page.getByTestId('flags.open').allTextContents();
    expect(keys).toEqual([
      'chat.voice_notes',
      'discovery.boost',
      'locale.fr',
      'payments.paused',
      'spotlight.enabled',
    ]);
    await expect(page.getByTestId('flags.table')).toContainText(
      '5 of 5 flags · 3 on · changes reach apps within a minute',
    );
    const french = rows(page).filter({ hasText: 'locale.fr' });
    await expect(french).toContainText(
      '10% · Platform: iOS, Android · App version 1.3.0 to latest · Country: NG',
    );
    await expect(french).toContainText('Member overrides: 2');
    // GAP-MOD02-48: the request waiting on it shows in its row and above the table.
    await expect(french).toContainText('Approval pending');
    await expect(page.getByTestId('flags.pending')).toContainText('Sent by Femi Admin');
    // GAP-MOD02-44: the name of whoever changed it, read with admins.read.
    await expect(french).toContainText('Femi Admin ·');
    await expect(rows(page).filter({ hasText: 'chat.voice_notes' })).toContainText(
      'Nobody while it is off',
    );
    await expect(rows(page).filter({ hasText: 'spotlight.enabled' })).toContainText('Kill switch');
    // GAP-MOD02-41: no waitlist count anywhere.
    await expect(page.getByText(/waitlist/i)).toHaveCount(0);
  });

  test('filters On, Off and Kill switches in the page', async ({ page }) => {
    await open(page, '/platform/flags');
    const filter = page.getByTestId('flags.filter');
    await filter.getByRole('button', { name: 'Off', exact: true }).click();
    await expect(page.getByTestId('flags.open')).toHaveText([
      'chat.voice_notes',
      'payments.paused',
    ]);
    await filter.getByRole('button', { name: 'Kill switches' }).click();
    await expect(page.getByTestId('flags.open')).toHaveText([
      'payments.paused',
      'spotlight.enabled',
    ]);
    await filter.getByRole('button', { name: 'On', exact: true }).click();
    await expect(page.getByTestId('flags.open')).toHaveCount(3);
  });

  test('without admins.read the last change shows its time only; without approvals.read, only my requests', async ({
    page,
  }) => {
    const console = await open(page, '/platform/flags', { permissions: ['config.flags'] });
    await expect(rows(page).filter({ hasText: 'locale.fr' })).not.toContainText('Femi Admin');
    await expect(page.getByTestId('flags.pending')).toContainText(
      'Your request is waiting for approval',
    );
    expect(console.state.calls.filter((call) => call.path.endsWith('/admins'))).toHaveLength(0);
    const asked = console.state.calls.find((call) => call.path.endsWith('/approvals'));
    expect(new URLSearchParams(asked?.query).get('tab')).toBe('mine');
    expect(new URLSearchParams(asked?.query).get('target_type')).toBe('feature_flags');
  });

  test('turns a kill switch off at once, with a reason and a fresh version', async ({ page }) => {
    const console = await open(page, '/platform/flags');
    // Only the kill switch that is on offers it.
    await expect(page.getByTestId('flags.kill')).toHaveCount(1);
    await page.getByRole('button', { name: 'Turn off now… spotlight.enabled' }).click();
    await expect(dialog(page)).toContainText('Turn off spotlight.enabled now?');
    await expect(dialog(page)).toContainText('without approval');
    await expect(dialog(page)).toContainText('Turning it back on later needs approval.');
    await dialog(page).getByLabel('Reason').fill('Stopping while we check reports.');
    await dialog(page).getByRole('button', { name: 'Turn off now' }).click();
    await expect(
      page.getByText('spotlight.enabled is off · reason logged · super admins told'),
    ).toBeVisible();
    expect(console.sent('PATCH /admin/v1/config/flags/{key}')).toEqual([
      { enabled: false, reason: 'Stopping while we check reports.' },
    ]);
    expect(ifMatches(console, 'PATCH')).toEqual([etagOf('spotlight.enabled')]);
  });

  test('a kill asks "Confirm it\'s you" when the API wants a fresh check, then turns it off once', async ({
    page,
  }) => {
    const console = await open(page, '/platform/flags');
    // The sign-in check has aged since the page was read: the write asks for a fresh one.
    console.state.recentlyVerified = false;
    await page.getByRole('button', { name: 'Turn off now… spotlight.enabled' }).click();
    await dialog(page).getByLabel('Reason').fill('Stopping while we check reports.');
    await dialog(page).getByRole('button', { name: 'Turn off now' }).click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to turn this kill switch off.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByText('spotlight.enabled is off')).toBeVisible();
    // The version read before the kill asked for the check; after it, the kill went once.
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
    expect(console.sent('PATCH /admin/v1/config/flags/{key}')).toHaveLength(1);
  });

  test('has no axe violations in light and dark', async ({ page }) => {
    await open(page, '/platform/flags');
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('narrow screens (Q17, A31k)', () => {
  test('a phone shows a read-only list, nothing to change', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await open(page, '/platform/flags');
    await expect(page.getByTestId('flags.phone').locator('li')).toHaveCount(5);
    await expect(page.getByTestId('flags.phone-count')).toHaveText(
      'Showing all 5 of 5 flags · change flags on a larger screen',
    );
    await expect(page.getByTestId('flags.kill')).toHaveCount(0);
    await expect(page.getByTestId('flags.edit')).toHaveCount(0);
    expect(await violations(page)).toEqual([]);
  });

  test('a tablet may turn a kill switch off but not edit', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await open(page, '/platform/flags');
    await expect(page.getByTestId('flags.kill')).toHaveCount(1);
    await expect(page.getByTestId('flags.edit')).toHaveCount(0);
    await expect(page.getByTestId('flags.new')).toHaveCount(0);
    await page.goto('/platform/flags/locale.fr');
    await expect(page.getByText('larger screen')).toBeVisible();
  });
});

test.describe('flag editor (A31b)', () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test('sends a change for approval with only what changed and the version it read', async ({
    page,
  }) => {
    const console = await open(page, '/platform/flags/locale.fr');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('locale.fr');
    await expect(page.getByTestId('flag.key')).toHaveAttribute('readonly', '');
    await expect(page.getByTestId('flag.kill-switch-text')).toContainText(
      'No. Making a flag a kill switch needs a database change.',
    );
    await expect(page.getByTestId('flag.platform.ios')).toBeChecked();
    await expect(page.getByTestId('flag.version-min')).toHaveValue('1.3.0');
    await expect(page.getByTestId('flag.countries')).toHaveValue('NG');
    await page.getByTestId('flag.rollout').fill('20');
    await page.getByTestId('rbac.reason').fill('French review done for discovery.');
    await page.getByTestId('flag.send').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(
      `…${FLAG_REQUEST_ACCEPTED.slice(-4)}`,
    );
    expect(console.sent('PATCH /admin/v1/config/flags/{key}')).toEqual([
      { rollout_percent: 20, reason: 'French review done for discovery.' },
    ]);
    expect(ifMatches(console, 'PATCH')).toEqual([etagOf('locale.fr')]);
  });

  test('the slider and the number move together', async ({ page }) => {
    await open(page, '/platform/flags/locale.fr');
    await page.getByTestId('flag.rollout-slider').fill('35');
    await expect(page.getByTestId('flag.rollout')).toHaveValue('35');
    await page.getByTestId('flag.rollout').fill('60');
    await expect(page.getByTestId('flag.rollout-slider')).toHaveValue('60');
  });

  test('refuses to send nothing, and a "to" version before the "from" one', async ({ page }) => {
    const console = await open(page, '/platform/flags/locale.fr');
    await page.getByTestId('rbac.reason').fill('Nothing changed here.');
    await page.getByTestId('flag.send').click();
    await expect(page.getByTestId('flag.send-why')).toHaveText(
      'Change something before you send it.',
    );
    await page.getByTestId('flag.version-max').fill('1.2.0');
    await page.getByTestId('flag.send').click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText(
      'The “to” version must be the same as or later than the “from” version.',
    );
    expect(console.sent('PATCH /admin/v1/config/flags/{key}')).toEqual([]);
  });

  test('role rules are shown read-only and sent back unchanged (GAP-MOD02-47)', async ({
    page,
  }) => {
    const console = await open(page, '/platform/flags/discovery.boost');
    await expect(page.getByTestId('flag.rules')).toContainText(
      'Member role is any of ACTIVE, SUPER. This rule is kept as it is when you save.',
    );
    await page.getByTestId('flag.countries').fill('NG, GH');
    await page.getByTestId('rbac.reason').fill('Add Ghana to the boost.');
    await page.getByTestId('flag.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('PATCH /admin/v1/config/flags/{key}')).toEqual([
      {
        rules: { countries: ['NG', 'GH'], roles: ['ACTIVE', 'SUPER'] },
        reason: 'Add Ghana to the boost.',
      },
    ]);
  });

  test('removing a rule sends the rules without it', async ({ page }) => {
    const console = await open(page, '/platform/flags/locale.fr');
    await page.getByTestId('flag.remove-rule.platforms').click();
    await expect(page.getByTestId('flag.add-rule.platforms')).toBeVisible();
    await page.getByTestId('rbac.reason').fill('All platforms now.');
    await page.getByTestId('flag.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('PATCH /admin/v1/config/flags/{key}')).toEqual([
      { rules: { countries: ['NG'], app_version: { min: '1.3.0' } }, reason: 'All platforms now.' },
    ]);
  });

  test('a flag changed since it was opened is refused, not overwritten', async ({ page }) => {
    const console = await open(page, '/platform/flags/locale.fr');
    console.answer('PATCH /admin/v1/config/flags/{key}', () => ({
      status: 412,
      json: { status: 412, reason: 'precondition_failed' },
    }));
    await page.getByTestId('flag.rollout').fill('20');
    await page.getByTestId('rbac.reason').fill('French review done for discovery.');
    await page.getByTestId('flag.send').click();
    // P-1016 (A9): said in the editor, which keeps the draft, rather than in a toast.
    await expect(page.getByTestId('flag.stale')).toContainText('Someone else changed this flag');
    await expect(page.getByTestId('flag.send')).toBeDisabled();
  });

  test('P-1016: A9 a 412 keeps the draft and blocks Send; "Load the latest" starts from the newest read, reason kept', async ({
    page,
  }) => {
    const { console, fake } = await openWithFlags(page, '/platform/flags/locale.fr');
    await expect(page.getByTestId('flag.rollout')).toHaveValue('10');
    await page.getByTestId('flag.rollout').fill('20');
    await page.getByTestId('rbac.reason').fill('French review done for discovery.');
    // Another admin's change lands after this page read the flag.
    const newer = fake.changeBehind('locale.fr', { rollout_percent: 15 });
    await page.getByTestId('flag.send').click();
    const stale = page.getByTestId('flag.stale');
    await expect(stale).toContainText('Someone else changed this flag');
    await expect(page.getByTestId('flag.send')).toBeDisabled();
    await expect(page.getByTestId('flag.rollout')).toHaveValue('20');
    await expect(page.getByTestId('rbac.reason')).toHaveValue('French review done for discovery.');
    await expect(page.getByTestId('rbac.sent')).toHaveCount(0);

    await page.getByTestId('flag.reload').click();
    await expect(stale).toHaveCount(0);
    await expect(page.getByTestId('flag.rollout')).toHaveValue('15');
    await expect(page.getByTestId('rbac.reason')).toHaveValue('French review done for discovery.');
    await expect(page.getByTestId('flag.send')).toBeEnabled();
    await page.getByTestId('flag.rollout').fill('20');
    await page.getByTestId('flag.send').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(
      `…${FLAG_REQUEST_ACCEPTED.slice(-4)}`,
    );
    expect(ifMatches(console, 'PATCH')).toEqual([etagOf('locale.fr'), newer]);
    expect(console.sent('PATCH /admin/v1/config/flags/{key}').at(-1)).toEqual({
      rollout_percent: 20,
      reason: 'French review done for discovery.',
    });
  });

  test('P-1016: A9 a newer read of the flag shows the notice instead of being used silently', async ({
    page,
  }) => {
    const { console, fake } = await openWithFlags(page, '/platform/flags/locale.fr');
    await page.getByTestId('flag.rollout').fill('20');
    await page.getByTestId('rbac.reason').fill('French review done for discovery.');
    await console.settled();
    const reads = () =>
      console.state.calls.filter(
        (call) => call.method === 'GET' && call.path === '/admin/v1/config/flags/locale.fr',
      ).length;
    const before = reads();
    fake.changeBehind('locale.fr', { rollout_percent: 15 });
    // The tab comes back into view: the flag is read again, at its newer version.
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(reads).toBeGreaterThan(before);
    await expect(page.getByTestId('flag.stale')).toContainText('Someone else changed this flag');
    await expect(page.getByTestId('flag.send')).toBeDisabled();
    await expect(page.getByTestId('flag.rollout')).toHaveValue('20');
    expect(console.sent('PATCH /admin/v1/config/flags/{key}')).toEqual([]);
  });

  test('shows the member overrides and the history from the audit log', async ({ page }) => {
    const console = await open(page, '/platform/flags/locale.fr');
    const overrides = page.getByTestId('flag.overrides');
    await expect(overrides).toContainText(`…${MEMBER_ID.slice(-4)}`);
    await expect(overrides).toContainText('Test account for the French review.');
    await expect(page.getByTestId('flag.history')).toContainText('Change a feature flag');
    await expect(page.getByTestId('flag.history')).toContainText('Femi Admin');
    const asked = console.state.calls.find((call) => call.path.endsWith('/audit'));
    const query = new URLSearchParams(asked?.query);
    expect(query.get('target_type')).toBe('feature_flags');
    expect(query.get('target_id')).toBe('locale.fr');
    // GAP-MOD02-42: no audience estimate.
    await expect(page.getByText(/About [\d,]+ members/)).toHaveCount(0);
    expect(await violations(page)).toEqual([]);
  });

  test('without audit.read there is no history and the log is not asked (GAP-MOD02-43)', async ({
    page,
  }) => {
    const console = await open(page, '/platform/flags/locale.fr', {
      permissions: ['config.flags'],
    });
    await expect(page.getByTestId('flag.overrides')).toBeVisible();
    await expect(page.getByTestId('flag.history')).toHaveCount(0);
    expect(console.state.calls.filter((call) => call.path.endsWith('/audit'))).toHaveLength(0);
  });

  test('an unknown key says so', async ({ page }) => {
    await open(page, '/platform/flags/no.such_flag');
    await expect(page.getByText('There is no flag with this key.')).toBeVisible();
  });
});

test.describe('new flag (A31b, create)', () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test('asks for a key, makes a kill switch only here, and sends the whole flag', async ({
    page,
  }) => {
    const console = await open(page, '/platform/flags', {}, { requests: [] });
    await page.getByTestId('flags.new').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('New flag');
    await page.getByTestId('flag.key').fill('payments.stop_all');
    await page.getByTestId('flag.description').fill('Stops every payment at once.');
    await page.getByTestId('flag.status').getByRole('button', { name: 'On' }).click();
    await page.getByTestId('flag.rollout').fill('100');
    await page.getByTestId('flag.add-rule.platforms').click();
    await page.getByTestId('flag.platform.android').check();
    await page.getByTestId('flag.kill-switch').getByRole('button', { name: 'Yes' }).click();
    await page.getByTestId('rbac.reason').fill('A switch for payment incidents.');
    await page.getByTestId('flag.send').click();
    await expect(page).toHaveURL(/\/platform\/flags$/);
    expect(console.sent('POST /admin/v1/config/flags')).toEqual([
      {
        key: 'payments.stop_all',
        description: 'Stops every payment at once.',
        enabled: true,
        rollout_percent: 100,
        rules: { platforms: ['android'] },
        is_kill_switch: true,
        reason: 'A switch for payment incidents.',
      },
    ]);
  });

  test('marks a bad key and a key in use', async ({ page }) => {
    const console = await open(page, '/platform/flags/new');
    await page.getByTestId('flag.key').fill('Payments Stop');
    await page.getByTestId('flag.description').fill('Stops payments.');
    await page.getByTestId('rbac.reason').fill('A switch for payment incidents.');
    await page.getByTestId('flag.send').click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText(
      'Use 2 to 80 lower-case letters, digits, dots or underscores.',
    );
    expect(console.sent('POST /admin/v1/config/flags')).toEqual([]);
    await page.getByTestId('flag.key').fill('locale.fr');
    await page.getByTestId('flag.send').click();
    await expect(page.getByText('A flag with this key already exists.')).toBeVisible();
  });
});

test('a request on another flag does not mark this one', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(
    page,
    '/platform/flags',
    {},
    { requests: [flagRequest({ target_id: 'chat.voice_notes' })] },
  );
  await expect(rows(page).filter({ hasText: 'locale.fr' })).not.toContainText('Approval pending');
  await expect(rows(page).filter({ hasText: 'chat.voice_notes' })).toContainText(
    'Approval pending',
  );
});

test.describe('a lapsed fresh check (P-1015)', () => {
  test('the list read is refused with reauth_required: "Confirm it\'s you", then it loads', async ({
    page,
  }) => {
    const console = await open(page, '/platform/flags', { recentlyVerified: false });
    const gate = page.getByTestId('step_up.gate');
    await expect(gate).toContainText("Confirm it's you to see this");
    // The page never opens the dialog by itself.
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await gate.getByTestId('step_up.gate_confirm').click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to see this page.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    await expect(gate).toHaveCount(0);
    await expect(rows(page).first()).toBeVisible();
    // Refused once, then read again once fresh.
    expect(
      console.state.calls.filter(
        (call) => call.method === 'GET' && call.path === '/admin/v1/config/flags',
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
  });
});
