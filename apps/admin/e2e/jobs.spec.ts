import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { FAILED_RUN_ID, answerJobs } from './support/ops';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/jobs` (MOD-02-ADM-02b), board A31j. Run now and Retry are only for a
// safe job (rule 17), each with a reason and behind "Confirm it's you"; the API files a request
// the worker carries out (202). The fake answers as the API does (`support/ops.ts`).
const ALL = ['jobs.read', 'jobs.run'];
const REASON = 'Numbers looked stale after the upgrade.';

const open = async (page: Page, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerJobs(console);
  await page.goto('/platform/jobs');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const table = (page: Page) => page.getByTestId('jobs.table');
const row = (page: Page, name: string) => table(page).getByRole('row', { name: new RegExp(name) });
const dialog = (page: Page) => page.getByTestId('jobs.dialog');

test.describe('jobs (A31j)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('every job A to Z with status, counts and the last error', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Jobs');
    await expect(table(page)).toContainText('4 of 4 jobs · 1 failing');
    await expect(table(page).getByRole('row').nth(1)).toContainText('billing.sync');
    await expect(row(page, 'billing.sync')).toContainText('Failing');
    await expect(row(page, 'billing.sync')).toContainText('0 · 0 · 3');
    await expect(row(page, 'billing.sync')).toContainText('timed out talking to the store');
    await expect(row(page, 'stats.refresh')).toContainText('Healthy');
    await expect(row(page, 'stats.refresh')).toContainText('38 s');
    await expect(row(page, 'erasure.run')).toContainText('Schedule only');
    await expect(row(page, 'vendor.health')).toContainText('Run requested');
    await expect(row(page, 'vendor.health').getByRole('button')).toHaveCount(0);
    await expect(page.getByTestId('jobs.failing')).toContainText('billing.sync is failing.');
    await expect(page.getByText("can't be started from here.")).toBeVisible();
  });

  test('filters: failing, can run now', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: 'Failing' }).click();
    await expect(table(page)).toContainText('1 of 4 jobs');
    await page.getByRole('button', { name: 'Can run now' }).click();
    await expect(table(page)).toContainText('3 of 4 jobs');
    await expect(table(page)).not.toContainText('erasure.run');
  });

  test('runs a safe job with a reason, behind "Confirm it\'s you"; requested, not started', async ({
    page,
  }) => {
    const console = await open(page);
    console.state.recentlyVerified = false;
    await page.getByRole('button', { name: 'Run now stats.refresh' }).click();
    await expect(dialog(page)).toContainText('Run stats.refresh now?');
    await expect(dialog(page)).toContainText(
      'Refreshes the dashboard numbers. Last run took 38 s.',
    );
    await dialog(page).getByRole('button', { name: 'Run now' }).click();
    await expect(dialog(page)).toContainText('Give a reason of 5 to 2,000 characters');
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Run now' }).click();
    await expect(page.getByTestId('step-up')).toContainText('run a job');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('jobs.requested')).toContainText(
      'stats.refresh run requested · reason logged',
    );
    const tries = console.state.calls.filter((call) => call.path.endsWith('/stats.refresh/run'));
    expect(tries).toHaveLength(2);
    expect(new Set(tries.map((call) => call.idempotencyKey)).size).toBe(1);
    expect(tries[1]?.body).toEqual({ reason: REASON });
  });

  test("retries the failed job's last run (GAP-MOD02-92)", async ({ page }) => {
    const console = await open(page);
    await page.getByRole('button', { name: 'Retry billing.sync' }).click();
    await expect(dialog(page)).toContainText('The last run failed: timed out talking to the store');
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('jobs.requested')).toContainText('billing.sync retry requested');
    const sent = console.state.calls.filter((call) => call.path.endsWith('/retry'));
    expect(sent.map((call) => call.path)).toEqual([`/admin/v1/jobs/runs/${FAILED_RUN_ID}/retry`]);
  });

  test('P-1021: C3 a job needing parameters, or one off, says so; a run that cannot be retried says so', async ({
    page,
  }) => {
    const console = await open(page);
    const toast = page.getByRole('region', { name: 'Notifications' });
    console.answer('POST /admin/v1/jobs/{name}/run', () =>
      problem(422, 'validation', { cause: 'params_required' }),
    );
    await page.getByRole('button', { name: 'Run now stats.refresh' }).click();
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Run now' }).click();
    await expect(toast).toContainText(
      'This job needs parameters, which this page can’t give. Ask an engineer to run it.',
    );

    console.answer('POST /admin/v1/jobs/{name}/run', () => problem(409, 'illegal_state'));
    await dialog(page).getByRole('button', { name: 'Run now' }).click();
    await expect(toast).toContainText(
      'This job can’t be run now: it’s turned off, or it isn’t a job that runs on demand.',
    );
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();

    console.answer('POST /admin/v1/jobs/runs/{id}/retry', () => problem(409, 'illegal_state'));
    await page.getByRole('button', { name: 'Retry billing.sync' }).click();
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Retry' }).click();
    await expect(toast).toContainText(
      'This run can’t be retried: the job is turned off or doesn’t run on demand, or its runs aren’t retried here.',
    );
  });

  test('without jobs.run the table has no actions', async ({ page }) => {
    await open(page, { permissions: ['jobs.read'] });
    await expect(table(page)).toBeVisible();
    await expect(table(page).getByRole('button')).toHaveCount(0);
  });

  test('has no axe violations in light and dark, table and dialog', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.getByRole('button', { name: 'Run now stats.refresh' }).click();
    await expect(dialog(page)).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('jobs on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('lists the jobs without actions', async ({ page }) => {
    await open(page);
    await expect(table(page)).toBeVisible();
    await expect(page.getByTestId('jobs.run')).toHaveCount(0);
    await expect(page.getByText('Running a job needs a larger screen.')).toBeVisible();
  });
});
