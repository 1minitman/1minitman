import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, me, type FakeConsole, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { DELETED, GOLD, MOVED_ON, OUTSIDE, answerSpotlight } from './support/spotlight';
import { mockSystem } from './support/shell';

// Admin spec A24 `/engagement/spotlight` (MOD-07-ADM-02, P-0894; TRX-669; coordinator rulings of
// 24 Dec 2026): turns by rotation week and city, rotation tabs by number only (no days, times or
// schedule note: GAP-MOD07-05, GAP-MOD07-29), member, position, Gold priority, start, end, status
// and stats; skip and cancel a scheduled turn through the reason dialog with an Idempotency-Key;
// the refusals said plainly. The city choices: the markets list (config.markets), else the
// admin's spotlight.manage city scopes, else a typed id with a note. No feature-flag state.

const NOW = new Date('2026-12-24T10:00:00Z'); // a Thursday: the week of Monday 21 Dec 2026
const MANAGER = ['spotlight.manage'];

/** `GET /me` with spotlight.manage held in these city scopes only. */
const cityScoped = (console: FakeConsole, ids: number[]) =>
  console.answer('GET /admin/v1/me', (_body, state) => {
    const body = me(state);
    return {
      status: 200,
      json: {
        ...body,
        permissions: body.permissions.map((item) =>
          item.key === 'spotlight.manage'
            ? { ...item, scopes: ids.map((id) => ({ kind: 'city', value: String(id) })) }
            : item,
        ),
      },
    };
  });

const open = async (
  page: Page,
  path = '/engagement/spotlight',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { theme?: 'light' | 'dark'; cityScopes?: number[] } = {},
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, options.theme);
  await page.clock.install({ time: NOW });
  await mockSystem(page);
  const console = await fakeConsoleApi(page, {
    permissions: [...MANAGER, 'config.markets'],
    ...initial,
  });
  const fake = answerSpotlight(console);
  if (options.cityScopes) cityScoped(console, options.cityScopes);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Spotlight');
  await fontsReady(page);
  return { console, ...fake };
};

const LAGOS = '/engagement/spotlight?city_id=17';

const rowOf = (page: Page, name: string) =>
  page
    .getByTestId('spotlight.table')
    .getByRole('row')
    .filter({ has: page.getByTestId('spotlight.member').getByText(name, { exact: true }) });

const act = async (page: Page, name: string, action: 'skip' | 'cancel', reason = 'Restricted') => {
  await rowOf(page, name).getByTestId(`spotlight.action.${action}`).click();
  await page.getByTestId('spotlight.reason').fill(reason);
  await page.getByTestId('spotlight.confirm').click();
};

test.describe('the Spotlight screen (A24, P-0894)', () => {
  test("this week's rotation 1 in Lagos: order, Gold first, a deleted member, live stats; the nav item", async ({
    page,
  }) => {
    const { queries } = await open(page);
    await expect(page.getByRole('link', { name: 'Spotlight' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByTestId('spotlight.week')).toHaveText('Week of 21 Dec 2026');
    await expect(page.getByTestId('spotlight.no_city')).toBeVisible();
    await page.getByTestId('spotlight.city').selectOption({ label: 'Lagos' });
    await expect(page).toHaveURL(/city_id=17/);
    await expect(page.getByTestId('spotlight.member')).toHaveText([
      'Ada',
      'Deleted member',
      'Bisi',
      'Chidi',
      'Dayo',
    ]);
    expect(queries.at(-1)).toEqual({ week: '2026-12-21', city_id: '17' });
    await expect(rowOf(page, 'Ada').getByTestId('spotlight.priority')).toHaveText('Gold first');
    await expect(rowOf(page, 'Bisi').getByTestId('spotlight.priority')).toHaveCount(0);
    await expect(rowOf(page, 'Ada').getByTestId('spotlight.status')).toHaveText('Scheduled');
    // A live turn shows its stats and offers no action.
    const live = rowOf(page, 'Bisi');
    await expect(live.getByTestId('spotlight.status')).toHaveText('Live');
    await expect(live.getByTestId('spotlight.impressions')).toHaveText('120');
    await expect(live.getByTestId('spotlight.likes')).toHaveText('7');
    await expect(live.getByRole('button')).toHaveCount(0);
    await expect(rowOf(page, 'Ada').getByTestId('spotlight.action.skip')).toBeVisible();
    await expect(rowOf(page, 'Ada').getByTestId('spotlight.action.cancel')).toBeVisible();
    // Rotations by number only: no days, times or schedule note.
    await expect(page.getByTestId('spotlight.rotations')).toHaveText(
      /Rotation 1\s*Rotation 2\s*Rotation 3/,
    );
    await expect(page.locator('main')).not.toContainText(/Monday|Wednesday|Friday|peak/i);
    // No flag state.
    await expect(page.locator('main')).not.toContainText('spotlight.enabled');
    expect(await violations(page)).toEqual([]);
  });

  test('skip: a reason is required; the turn is skipped; one key per request', async ({ page }) => {
    const { console } = await open(page, LAGOS);
    await rowOf(page, 'Ada').getByTestId('spotlight.action.skip').click();
    await expect(page.getByTestId('spotlight.dialog')).toContainText(
      "Ada's turn in rotation 1 will not run.",
    );
    await page.getByTestId('spotlight.confirm').click();
    await expect(page.getByText('Write a reason (5 to 2,000 characters).')).toBeVisible();
    expect(console.sent(`POST /admin/v1/spotlight/${GOLD}/skip`)).toHaveLength(0);
    await page.getByTestId('spotlight.reason').fill('Member is restricted');
    await page.getByTestId('spotlight.confirm').click();
    await expect(page.getByText("Ada's turn is skipped.")).toBeVisible();
    await expect(rowOf(page, 'Ada').getByTestId('spotlight.status')).toHaveText('Skipped');
    await expect(rowOf(page, 'Ada').getByRole('button')).toHaveCount(0);
    expect(console.sent(`POST /admin/v1/spotlight/${GOLD}/skip`)).toEqual([
      { reason: 'Member is restricted' },
    ]);
    expect(console.keys(`POST /admin/v1/spotlight/${GOLD}/skip`)).toEqual([expect.any(String)]);
  });

  test("cancel: the deleted member's turn is cancelled", async ({ page }) => {
    const { console } = await open(page, LAGOS);
    await act(page, 'Deleted member', 'cancel', 'Account closed');
    await expect(page.getByText("Deleted member's turn is cancelled.")).toBeVisible();
    await expect(rowOf(page, 'Deleted member').getByTestId('spotlight.status')).toHaveText(
      'Cancelled',
    );
    expect(console.sent(`POST /admin/v1/spotlight/${DELETED}/cancel`)).toEqual([
      { reason: 'Account closed' },
    ]);
  });

  test('a turn no longer scheduled (409) and one outside the scope (404) are said plainly', async ({
    page,
  }) => {
    const { console } = await open(page, LAGOS);
    await act(page, 'Chidi', 'cancel');
    await expect(
      page.getByText('This turn is no longer scheduled. The list is updated.'),
    ).toBeVisible();
    await expect(rowOf(page, 'Chidi').getByTestId('spotlight.status')).toHaveText('Skipped');
    await act(page, 'Dayo', 'skip');
    await expect(page.getByText('This turn is outside your scope.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/spotlight/${MOVED_ON}/cancel`)).toHaveLength(1);
    expect(console.sent(`POST /admin/v1/spotlight/${OUTSIDE}/skip`)).toHaveLength(1);
  });

  test('the rotation tabs and the week are in the URL; this week comes back', async ({ page }) => {
    const { queries } = await open(page, LAGOS);
    await page
      .getByTestId('spotlight.rotations')
      .getByRole('button', { name: 'Rotation 2' })
      .click();
    await expect(page).toHaveURL(/rotation=2/);
    await expect(page.getByTestId('spotlight.member')).toHaveText(['Efe']);
    await expect(rowOf(page, 'Efe').getByTestId('spotlight.status')).toHaveText('Done');
    await expect(rowOf(page, 'Efe').getByRole('button')).toHaveCount(0);
    await page
      .getByTestId('spotlight.rotations')
      .getByRole('button', { name: 'Rotation 3' })
      .click();
    await expect(page.getByTestId('spotlight.empty')).toHaveText(
      'No turns in rotation 3 for this week and city.',
    );
    await page.getByTestId('spotlight.week_previous').click();
    await expect(page).toHaveURL(/week=2026-12-14/);
    await expect(page.getByTestId('spotlight.week')).toHaveText('Week of 14 Dec 2026');
    await expect.poll(() => queries.at(-1)).toEqual({ week: '2026-12-14', city_id: '17' });
    await page.getByTestId('spotlight.week_next').click();
    await page.getByTestId('spotlight.week_next').click();
    await expect(page).toHaveURL(/week=2026-12-28/);
    await page.getByTestId('spotlight.week_now').click();
    await expect(page.getByTestId('spotlight.week')).toHaveText('Week of 21 Dec 2026');
    await expect(page.getByTestId('spotlight.week_now')).toHaveCount(0);
  });

  test('a week in the URL is moved to its Monday', async ({ page }) => {
    const { queries } = await open(page, '/engagement/spotlight?city_id=17&week=2027-01-01');
    await expect(page.getByTestId('spotlight.week')).toHaveText('Week of 28 Dec 2026');
    await expect.poll(() => queries.at(-1)).toEqual({ week: '2026-12-28', city_id: '17' });
  });

  test('without config.markets: the cities the admin holds spotlight.manage in', async ({
    page,
  }) => {
    const { console } = await open(
      page,
      undefined,
      { permissions: MANAGER },
      { cityScopes: [18, 17] },
    );
    const choices = page.getByTestId('spotlight.city').locator('option');
    await expect(choices).toHaveText(['Choose a city', 'City 17', 'City 18']);
    expect(console.sent('GET /admin/v1/config/markets/cities')).toHaveLength(0);
    await page.getByTestId('spotlight.city').selectOption({ label: 'City 17' });
    await expect(page.getByTestId('spotlight.member').first()).toHaveText('Ada');
    await expect(page.getByTestId('spotlight.city_field')).toHaveCount(0);
  });

  test('one city held: it is chosen', async ({ page }) => {
    await open(page, undefined, { permissions: MANAGER }, { cityScopes: [17] });
    await expect(page.getByTestId('spotlight.city')).toHaveValue('17');
    await expect(page.getByTestId('spotlight.member').first()).toHaveText('Ada');
  });

  test('neither: a typed city id, with the note; a city outside the scope says so', async ({
    page,
  }) => {
    await open(page, undefined, { permissions: MANAGER });
    await expect(page.getByTestId('spotlight.city')).toHaveCount(0);
    await expect(page.getByTestId('spotlight.city_note')).toHaveText(
      "The city list needs Markets access. Type the city's id.",
    );
    await page.getByTestId('spotlight.city_field').fill('99');
    await page.getByTestId('spotlight.city_go').click();
    await expect(page).toHaveURL(/city_id=99/);
    await expect(page.getByTestId('spotlight.out_of_scope')).toHaveText(
      'This city is outside your scope.',
    );
    await page.getByTestId('spotlight.city_field').fill('17');
    await page.getByTestId('spotlight.city_go').click();
    await expect(page.getByTestId('spotlight.member').first()).toHaveText('Ada');
  });

  test('without spotlight.manage there is no nav item and the route is refused', async ({
    page,
  }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ['config.remote'] });
    answerSpotlight(console);
    await page.goto('/engagement/tuning');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Spotlight' }),
    ).toHaveCount(0);
    await page.goto('/engagement/spotlight?city_id=17');
    await expect(page.getByTestId('spotlight.table')).toHaveCount(0);
    expect(console.sent('GET /admin/v1/spotlight')).toHaveLength(0);
  });
});

test.describe('Spotlight accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`${LAGOS} has no violations in the ${theme} theme`, async ({ page }) => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await open(page, LAGOS, {}, { theme });
        await expect(page.getByTestId('spotlight.table')).toBeVisible();
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
