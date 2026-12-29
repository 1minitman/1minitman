import { expect, test, type Page } from '@playwright/test';
import { GOOD_CODE } from './support/console-api';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { violations } from './support/axe';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import {
  BURST_RULE,
  CASH_RULE,
  GONE_RULE,
  HIT_MEMBER,
  NEW_APPROVAL,
  OLD_RULE,
  PENDING_APPROVAL,
  answerSafetyRules,
} from './support/safety-rules';
import { mockSystem } from './support/shell';

// Admin spec A17 `/safety/rules` (MOD-09-ADM-04, P-0792; MOD-09 plan rules 28–31; TRX-567;
// coordinator, 22 Dec 2026): the list, a rule's hits, its change sent for approval, the dry run,
// a new rule, rule 29's check in the console, and the pending change that blocks another.

const MANAGER = ['cases.read', 'abuse_rules.manage', 'users.read'];
const READER = ['cases.read'];

const open = async (
  page: Page,
  path = '/safety/rules',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MANAGER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const fake = answerSafetyRules(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const keys = (page: Page) => page.getByTestId('rules.table').getByTestId('rules.key');
const PATCH = `PATCH /admin/v1/abuse-rules/${CASH_RULE}`;
const CREATE = 'POST /admin/v1/abuse-rules';
const TEST = `POST /admin/v1/abuse-rules/${CASH_RULE}/test`;
const TEST_NEW = 'POST /admin/v1/abuse-rules/test';
// A nested quantifier rule 29 refuses. Built from parts: test data that is never compiled.
const NESTED = ['(a', '+)+'].join('');

test.describe('abuse rules (A17, P-0792)', () => {
  test('the list: by key; kind and action words; off and waiting badges; hits; the nav item', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Abuse rules');
    await expect(page.getByRole('link', { name: 'Abuse rules' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(keys(page)).toHaveText(['burst.messages', 'old.words', 'payments.cash_app']);
    const rows = page.getByTestId('rules.table').getByRole('row');
    const burst = rows.filter({ hasText: 'burst.messages' });
    await expect(burst.getByTestId('rules.kind')).toHaveText('Velocity');
    await expect(burst.getByTestId('rules.action')).toHaveText('Restrict automatically');
    await expect(burst.getByTestId('rules.pending')).toHaveText('Waiting for approval');
    await expect(burst.getByTestId('rules.hits')).toHaveText('40');
    await expect(rows.filter({ hasText: 'old.words' }).getByTestId('rules.active')).toHaveText(
      'Off',
    );
    await expect(page.getByTestId('rules.new')).toBeVisible();
  });

  test('filters and the sort live in the URL', async ({ page }) => {
    const { state } = await open(page);
    await page.getByTestId('rules.kind_filter').selectOption('keyword');
    await expect(page).toHaveURL(/kind=keyword/);
    await expect(keys(page)).toHaveText(['old.words']);
    await page.getByTestId('rules.kind_filter').selectOption('');
    await page.getByTestId('rules.active_filter').selectOption('true');
    await page.getByTestId('rules.sort').selectOption('hits_7d:desc');
    await expect(page).toHaveURL(/active=true/);
    await expect(page).toHaveURL(/sort=hits_7d/);
    await expect(keys(page)).toHaveText(['burst.messages', 'payments.cash_app']);
    await page.goto('/safety/rules?surface=bio&sort=key:asc&kind=nope');
    await expect(keys(page)).toHaveText(['payments.cash_app']);
    // Only what the API accepts is sent: the bad kind and the default sort stay out.
    expect(state.lastQuery).toBe('surface=bio');
  });

  test('a rule: its details and hits; no matched text; a member links only with users.read', async ({
    page,
  }) => {
    await open(page, `/safety/rules/${CASH_RULE}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('payments.cash_app');
    await expect(page.getByTestId('rule.details_kind')).toHaveText('Pattern');
    await expect(page.getByTestId('rule.details_pattern')).toHaveText('cash ?app');
    await expect(page.getByTestId('rule.details_version')).toHaveText('3');
    await expect(page.getByTestId('rule.details_updated')).toContainText('Ngozi Eze');
    const hits = page.getByTestId('rule.hits');
    await expect(hits).toContainText('The matched text is never stored or shown.');
    await expect(page.getByTestId('rule.by_surface')).toContainText('message');
    await expect(
      page.getByTestId('rule.hits_table').getByTestId('rule.hit_member_link'),
    ).toHaveAttribute('href', `/members/${HIT_MEMBER}`);
    // An erased member is never a link.
    await expect(page.getByTestId('rule.hits_table').getByTestId('rule.hit_member')).toHaveText(
      'Erased member',
    );
    await page.getByTestId('rule.hits_days').selectOption('7');
    await expect(page.getByTestId('rule.hits_table')).toBeVisible();
  });

  test('without users.read a hit’s member is a name, not a link', async ({ page }) => {
    await open(page, `/safety/rules/${CASH_RULE}`, { permissions: READER });
    await expect(
      page.getByTestId('rule.hits_table').getByTestId('rule.hit_member_link'),
    ).toHaveCount(0);
    await expect(
      page.getByTestId('rule.hits_table').getByTestId('rule.hit_member').first(),
    ).toHaveText('Tunde');
  });

  test('a change: the whole rule with If-Match as the version, a reason and a key; then it waits', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/rules/${CASH_RULE}`);
    await expect(page.getByTestId('rule.key')).toHaveCount(0);
    await page.getByTestId('rule.name').fill('Payment apps and links');
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rule.form')).toContainText('Write a reason of 5 to 2,000');
    expect(console.sent(PATCH)).toEqual([]);
    await page.getByTestId('rule.reason').fill('Catch the link form too');
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    // The fake answers 412 unless If-Match is "3", the version the page read.
    expect(console.sent(PATCH)).toEqual([
      {
        name: 'Payment apps and links',
        kind: 'regex',
        pattern: 'cash ?app',
        applies_to: ['bio', 'message'],
        action: 'warn_receiver',
        locales: ['en'],
        is_active: true,
        reason: 'Catch the link form too',
      },
    ]);
    expect(console.keys(PATCH)[0]).toMatch(/.+/);
    // Waiting for approval: no other change is offered, only the link to the request.
    await expect(page.getByTestId('rule.pending')).toBeVisible();
    await expect(page.getByTestId('rule.form')).toHaveCount(0);
    await expect(
      page.getByTestId('rule.pending').getByRole('link', { name: 'View request' }),
    ).toHaveAttribute('href', `/access/approvals/${NEW_APPROVAL}`);
  });

  test('changed elsewhere meanwhile is 412, and "Load the latest" shows it', async ({ page }) => {
    const { changeElsewhere } = await open(page, `/safety/rules/${CASH_RULE}`);
    changeElsewhere(CASH_RULE);
    await page.getByTestId('rule.reason').fill('Turn it off for now');
    await page.getByTestId('rule.active').uncheck();
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rule.stale')).toBeVisible();
    await page.getByTestId('rule.stale').getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('rule.details_version')).toHaveText('4');
    await expect(page.getByTestId('rule.stale')).toHaveCount(0);
  });

  test('a rule waiting for approval offers no change, only the request', async ({ page }) => {
    await open(page, `/safety/rules/${BURST_RULE}`);
    await expect(page.getByTestId('rule.details_threshold')).toHaveText(
      '20 events within 60 seconds',
    );
    await expect(page.getByTestId('rule.form')).toHaveCount(0);
    await expect(
      page.getByTestId('rule.pending').getByRole('link', { name: 'View request' }),
    ).toHaveAttribute('href', `/access/approvals/${PENDING_APPROVAL}`);
  });

  test('rule 29 in the console: a refused pattern says why and where, and nothing is sent', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/rules/${CASH_RULE}`);
    await page.getByTestId('rule.pattern').fill(NESTED);
    await page.getByTestId('rule.reason').fill('Tighter pattern');
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rule.form')).toContainText(
      'This pattern can’t be used: a repeated group holds another repeat (at character 1).',
    );
    expect(console.sent(PATCH)).toEqual([]);
    // Rule 30: only velocity and classifier rules can restrict automatically.
    await expect(
      page.getByTestId('rule.action').locator('option[value="auto_restrict"]'),
    ).toBeDisabled();
    await page.getByTestId('rule.kind').selectOption('velocity');
    await expect(page.getByTestId('rule.pattern')).toHaveCount(0);
    await expect(page.getByTestId('rule.window_seconds')).toBeVisible();
    await expect(
      page.getByTestId('rule.action').locator('option[value="auto_restrict"]'),
    ).toBeEnabled();
  });

  test('a pattern the server refuses shows the field code’s words, never its English', async ({
    page,
  }) => {
    const { console, state } = await open(page, `/safety/rules/${CASH_RULE}`);
    state.refusePattern = true;
    await page.getByTestId('rule.reason').fill('Same pattern, new name');
    await page.getByTestId('rule.name').fill('Payment apps (all)');
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rule.form')).toContainText('Check Pattern');
    await expect(page.getByTestId('rule.form')).not.toContainText('Refused (');
    expect(console.sent(PATCH)).toHaveLength(1);
  });

  // P-1206 (TRX-980; GAP-MOD09-91, GAP-MOD09-99): a refusal the console's own check did not
  // foresee, with the server's reason and position, reads exactly as the console's own does.
  test('P-1206: a save the server refuses with a reason and position shows them under the pattern', async ({
    page,
  }) => {
    const { console, state } = await open(page, `/safety/rules/${CASH_RULE}`);
    state.refusePattern = true;
    state.patternRefusal = { reason: 'too_many_paths', position: 4 };
    await page.getByTestId('rule.pattern').fill('cash.?app');
    await page.getByTestId('rule.reason').fill('Allow a separator');
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rule.pattern')).toHaveAccessibleDescription(
      /This pattern can.t be used: it can match in too many ways \(at character 5\)\./,
    );
    await expect(page.getByTestId('rule.form')).not.toContainText('Check Pattern');
    await expect(page.getByTestId('rule.form')).not.toContainText('Refused (');
    expect(console.sent(PATCH)).toHaveLength(1);
    expect(await violations(page)).toEqual([]);
  });

  test('P-1206: the dry run refused on draft.pattern with a reason and position says so under the pattern', async ({
    page,
  }) => {
    const { console, state } = await open(page, `/safety/rules/${CASH_RULE}`);
    state.testPatternRefusal = { reason: 'nested_quantifier', position: 2 };
    await page.getByTestId('rule.pattern').fill('cash.?app');
    await page.getByTestId('rule.sample').fill('my cash app is open');
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.pattern')).toHaveAccessibleDescription(
      /This pattern can.t be used: a repeated group holds another repeat \(at character 3\)\./,
    );
    await expect(page.getByTestId('rule.test_error')).toHaveText(
      'The pattern was refused. The reason is under the pattern.',
    );
    await expect(page.getByTestId('rule.form')).not.toContainText('Refused (');
    expect(console.sent(TEST)).toHaveLength(1);
  });

  test('P-1015: a dry run refused with reauth_required asks "Confirm it\'s you", then runs', async ({
    page,
  }) => {
    const { console, state } = await open(page, `/safety/rules/${CASH_RULE}`, {
      permissions: READER,
    });
    state.testReauth = true;
    console.state.recentlyVerified = false;
    await page.getByTestId('rule.sample').fill('send it to my cash app');
    await page.getByTestId('rule.sample_surface').selectOption('message');
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to test an abuse rule.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rule.test_rule')).toHaveText('Receiver warned');
    expect(console.sent(TEST)).toHaveLength(2);
  });

  test('the dry run: the sample and the unsaved form as the draft; the outcome and keys; 429', async ({
    page,
  }) => {
    const { console, state } = await open(page, `/safety/rules/${CASH_RULE}`, {
      permissions: READER,
    });
    // Reading only: no change form, but the dry run.
    await expect(page.getByTestId('rule.read_only')).toBeVisible();
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.test')).toContainText('Enter a sample');
    expect(console.sent(TEST)).toEqual([]);
    await page.getByTestId('rule.sample').fill('send it to my cash app');
    await page.getByTestId('rule.sample_surface').selectOption('message');
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.test_rule')).toHaveText('Receiver warned');
    await expect(page.getByTestId('rule.test_rule_set')).toHaveText('Receiver warned');
    await expect(page.getByTestId('rule.test_matched')).toHaveText('payments.cash_app');
    expect(console.sent(TEST)).toEqual([
      {
        sample: 'send it to my cash app',
        surface: 'message',
        draft: {
          kind: 'regex',
          pattern: 'cash ?app',
          action: 'warn_receiver',
          applies_to: ['bio', 'message'],
          locales: ['en'],
        },
      },
    ]);
    state.testLimited = true;
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.test_error')).toHaveText(
      'You’ve tried too many samples. Wait a minute and try again.',
    );
  });

  test('the dry run takes the unsaved pattern', async ({ page }) => {
    const { console } = await open(page, `/safety/rules/${CASH_RULE}`);
    await page.getByTestId('rule.pattern').fill('paypal');
    await page.getByTestId('rule.sample').fill('my paypal is open');
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.test_rule')).toHaveText('Receiver warned');
    expect((console.sent(TEST)[0] as { draft: { pattern: string } }).draft.pattern).toBe('paypal');
    // A pattern the console refuses is never sent to the dry run either.
    await page.getByTestId('rule.pattern').fill(NESTED);
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.test_draft_invalid')).toBeVisible();
    expect(console.sent(TEST)).toHaveLength(1);
  });

  test('P-1021: X8 (k) the dry run’s 422 on the pattern is said under the pattern, never in the API’s English', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/rules/${CASH_RULE}`);
    console.answer(TEST, () =>
      problem(422, 'validation', {
        errors: [
          {
            // As the API names it (P-1205 found the fake said `pattern`, so the form never saw it).
            path: 'draft.pattern',
            code: 'invalid_format',
            message: 'Refused (nested_quantifier) at position 4',
          },
        ],
      }),
    );
    await page.getByTestId('rule.pattern').fill('cash.?app');
    await page.getByTestId('rule.sample').fill('my cash app is open');
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.pattern')).toHaveAccessibleDescription(
      /Check Pattern: it isn.t in the right format\./,
    );
    await expect(page.getByTestId('rule.test_error')).toHaveText(
      'The pattern was refused. The reason is under the pattern.',
    );
    await expect(page.getByTestId('rule.pattern')).toHaveValue('cash.?app');
    await expect(page.getByTestId('rule.form')).not.toContainText('Refused (');
  });

  test('a new rule: its body; a key in use; sent for approval', async ({ page }) => {
    const { console } = await open(page, '/safety/rules');
    await page.getByTestId('rules.new').click();
    await expect(page.getByTestId('rule.form')).toBeVisible();
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rule.form')).toContainText('Fill this in.');
    expect(console.sent(CREATE)).toEqual([]);
    await page.getByTestId('rule.key').fill('payments.cash_app');
    await page.getByTestId('rule.name').fill('Bank transfer asks');
    await page.getByTestId('rule.kind').selectOption('classifier');
    await page.getByTestId('rule.min_score').fill('0.85');
    await page.getByTestId('rule.surface.message').check();
    await page.getByTestId('rule.surface.nickname').check();
    await page.getByTestId('rule.action').selectOption('auto_restrict');
    await page.getByTestId('rule.reason').fill('Money asks in first messages');
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rule.form')).toContainText(
      'That key is already used by another rule.',
    );
    await page.getByTestId('rule.key').fill('money.bank_asks');
    await page.getByTestId('rule.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent(CREATE).at(-1)).toEqual({
      key: 'money.bank_asks',
      name: 'Bank transfer asks',
      kind: 'classifier',
      applies_to: ['nickname', 'message'],
      action: 'auto_restrict',
      threshold: { min_score: 0.85 },
      locales: [],
      is_active: true,
      reason: 'Money asks in first messages',
    });
    expect(console.keys(CREATE)).toHaveLength(2);
    expect(new Set(console.keys(CREATE)).size).toBe(2);
  });

  // GAP-MOD09-90 (P-1205, TRX-979): a new rule is tried before it is sent for approval.
  test('P-1205: a new rule is tried on a sample as the form holds it; a refused pattern is said under it', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/rules/new');
    await expect(page.getByTestId('rule.test')).toBeVisible();
    // The form is checked first: nothing is sent while it has problems.
    await page.getByTestId('rule.sample').fill('send it to my cash app');
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.test_draft_invalid')).toBeVisible();
    expect(console.sent(TEST_NEW)).toEqual([]);
    await page.getByTestId('rule.name').fill('Cash app asks');
    await page.getByTestId('rule.kind').selectOption('keyword');
    await page.getByTestId('rule.pattern').fill('my cash');
    await page.getByTestId('rule.surface.message').check();
    await page.getByTestId('rule.action').selectOption('block_inline');
    await page.getByTestId('rule.sample_surface').selectOption('message');
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.test_rule')).toHaveText('Blocked where typed');
    await expect(page.getByTestId('rule.test_rule_set')).toHaveText('Blocked where typed');
    // Only live rules are named: the new rule has no key until it is approved.
    await expect(page.getByTestId('rule.test_matched')).toHaveText('payments.cash_app');
    expect(console.sent(TEST_NEW)).toEqual([
      {
        sample: 'send it to my cash app',
        surface: 'message',
        draft: {
          kind: 'keyword',
          pattern: 'my cash',
          action: 'block_inline',
          applies_to: ['message'],
          locales: [],
        },
      },
    ]);
    // Nothing is sent for approval by trying it.
    expect(console.sent(CREATE)).toEqual([]);
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => localStorage.setItem('mm-theme', 'dark'));
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await fontsReady(page);
    expect(await violations(page)).toEqual([]);
    // A pattern the server refuses is said under the pattern, in the console's words.
    await page.getByTestId('rule.name').fill('Cash app asks');
    await page.getByTestId('rule.kind').selectOption('regex');
    await page.getByTestId('rule.pattern').fill('cash.?app');
    await page.getByTestId('rule.surface.message').check();
    await page.getByTestId('rule.sample').fill('my cash app is open');
    console.answer(TEST_NEW, () =>
      problem(422, 'validation', {
        errors: [
          {
            path: 'draft.pattern',
            code: 'invalid_format',
            message: 'Refused (nested_quantifier) at position 4',
            // P-1206 (TRX-980): the API names the reason and position here too.
            reason: 'nested_quantifier',
            position: 4,
          },
        ],
      }),
    );
    await page.getByTestId('rule.test_run').click();
    await expect(page.getByTestId('rule.pattern')).toHaveAccessibleDescription(
      /This pattern can.t be used: a repeated group holds another repeat \(at character 5\)\./,
    );
    await expect(page.getByTestId('rule.test_error')).toHaveText(
      'The pattern was refused. The reason is under the pattern.',
    );
    await expect(page.getByTestId('rule.form')).not.toContainText('Refused (');
  });

  test('without abuse_rules.manage: no new rule, no change form; an unknown rule', async ({
    page,
  }) => {
    await open(page, '/safety/rules', { permissions: READER });
    await expect(page.getByTestId('rules.new')).toHaveCount(0);
    await page.goto('/safety/rules/new');
    await expect(page.getByTestId('rule.no_manage')).toBeVisible();
    await expect(page.getByTestId('rule.form')).toHaveCount(0);
    await page.goto(`/safety/rules/${OLD_RULE}`);
    await expect(page.getByTestId('rule.read_only')).toBeVisible();
    await page.goto(`/safety/rules/${GONE_RULE}`);
    await expect(page.getByTestId('rule.not_found')).toBeVisible();
  });
});
