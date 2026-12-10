import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import {
  ADMIN_ID,
  EDGE_WINDOWS,
  GOOD_CODE,
  GOOD_PASSWORD,
  OTHER_ADMIN_ID,
  SAFARI_IPHONE,
  addPasskeyDevice,
  cancelPasskeyPrompts,
  fakeConsoleApi,
  fakeSession,
  forwardClock,
  passkeyFactor,
  problem,
  totpFactor,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A03, console slice 2 (MOD-01-ADM-02): "Confirm it's you", the idle warning and
// lock, the stream, and `/access/sessions`. `/admin/v1` is answered by `support/console-api.ts`.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWN_OTHER = '00000000-0000-4000-8000-0000000000b1';
const THEIRS_LIVE = '00000000-0000-4000-8000-0000000000c1';
const THEIRS_IDLE = '00000000-0000-4000-8000-0000000000c2';
const THEIRS_ENDED = '00000000-0000-4000-8000-0000000000c3';
const SUPER = ['admins.manage', 'admins.sessions.revoke'];

const ownSessions = () => [
  fakeSession(),
  fakeSession({
    id: OWN_OTHER,
    user_agent: SAFARI_IPHONE,
    factor: { kind: 'totp', label: 'Work phone' },
    created_at: '2026-03-01T21:05:00.000Z',
  }),
  fakeSession({ id: THEIRS_ENDED, status: 'revoked', revoke_reason: 'sign_out' }),
];
// Made-up admins: a display name and the masked e-mail the API serves (never the address).
const ME = {
  admin_id: ADMIN_ID,
  admin_display_name: 'Kemi Admin',
  admin_email_masked: 'k***@example.com',
};
const THEM = {
  admin_id: OTHER_ADMIN_ID,
  admin_display_name: 'Bola Admin',
  admin_email_masked: 'b***@example.com',
};
const everyone = () => [
  { ...fakeSession(), ...ME },
  { ...fakeSession({ id: OWN_OTHER, user_agent: SAFARI_IPHONE }), ...ME },
  {
    ...fakeSession({
      id: THEIRS_LIVE,
      user_agent: EDGE_WINDOWS,
      ip: '198.51.100.9',
      ip_city: 'London',
      ip_country: 'GB',
    }),
    ...THEM,
  },
  { ...fakeSession({ id: THEIRS_IDLE, status: 'idle', factor: null }), ...THEM },
  {
    ...fakeSession({ id: THEIRS_ENDED, status: 'revoked', revoke_reason: 'password_changed' }),
    ...THEM,
  },
];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  theme?: 'light' | 'dark',
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, initial);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  // Every answer read before a test moves the clock: one read after the move would set the
  // page's API clock (from its Date header) behind by the move.
  await console.settled();
  return console;
};
const stepUp = (page: Page) => page.getByTestId('step-up');
const confirmWithCode = async (page: Page, code = GOOD_CODE) => {
  await page.getByTestId('step-up.code').fill(code);
  await page.getByTestId('step-up.confirm').click();
};

// Board A02d "Where you're signed in": the same list on "Your security", live sessions only.
test.describe('your sessions on Your security', () => {
  test('lists the live sessions and ends another one, with a key', async ({ page }) => {
    const console = await open(page, '/account/security', { ownSessions: ownSessions() });
    const card = page.getByTestId('security.sessions');
    await expect(card.getByRole('heading', { level: 2 })).toHaveText("Where you're signed in");
    const table = page.getByTestId('security.sessions.table');
    // The ended session is not listed here.
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(table).toContainText('Chrome on macOS');
    await expect(table).toContainText('Laptop · Passkey');
    await expect(table).toContainText('Safari on iPhone');
    await expect(table).toContainText('Work phone · Authenticator app');
    await expect(table.getByText('This session')).toHaveCount(1);
    await expect(card).toContainText('Sessions lock after 30 minutes idle.');
    // Only the other session can be ended.
    await expect(page.getByTestId('security.sessions.end')).toHaveCount(1);

    await page.getByTestId('security.sessions.end').click();
    const dialog = page.getByRole('alertdialog', { name: 'End your session on Safari on iPhone?' });
    // No reason and no fresh check for an own session (the API asks for neither).
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'End session' }).click();
    await expect(page.getByText('Session ended.')).toBeVisible();
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    const keys = console.keys('DELETE /admin/v1/me/sessions/{session_id}');
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(UUID);
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await expect(page.getByTestId('security.sessions.only-this')).toHaveText(
      'Only this session is signed in.',
    );
  });

  test('"Sign out other sessions" on the card ends the others; with none, it is not offered', async ({
    page,
  }) => {
    const console = await open(page, '/account/security', { ownSessions: ownSessions() });
    const card = page.getByTestId('security.sessions');
    await card.getByTestId('sessions.sign-out-others').click();
    await page
      .getByRole('alertdialog', { name: 'Sign out your other sessions?' })
      .getByRole('button', { name: 'Sign out other sessions' })
      .click();
    await expect(page.getByText('Other sessions signed out: 1.')).toBeVisible();
    expect(console.keys('POST /admin/v1/me/sessions/revoke-others')).toHaveLength(1);
    await expect(page.getByTestId('security.sessions.only-this')).toBeVisible();
    await expect(card.getByTestId('sessions.sign-out-others')).toHaveCount(0);
  });

  test('a session that already ended says so and the list is read again', async ({ page }) => {
    const console = await open(page, '/account/security', { ownSessions: ownSessions() });
    console.answer('DELETE /admin/v1/me/sessions/{session_id}', (_body, state) => {
      for (const item of state.ownSessions) if (item.id === OWN_OTHER) item.status = 'expired';
      return problem(409, 'illegal_state');
    });
    await page.getByTestId('security.sessions.end').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'End session' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(page.getByTestId('security.sessions.table').locator('tbody tr')).toHaveCount(1);
    await expect(page.getByTestId('security.sessions.end')).toHaveCount(0);
  });

  test('when the list does not load, the card says so and can try again', async ({ page }) => {
    const console = await open(page, '/account/security');
    console.answer('GET /admin/v1/me/sessions', () => problem(500, 'internal'));
    await page.reload();
    const card = page.getByTestId('security.sessions');
    await expect(card).toContainText("The sessions didn't load.");
    console.answer('GET /admin/v1/me/sessions', (_body, state) => ({
      status: 200,
      json: { items: state.ownSessions },
    }));
    await card.getByRole('button', { name: /again|retry/i }).click();
    await expect(page.getByTestId('security.sessions.table')).toBeVisible();
  });
});

test.describe('your own sessions', () => {
  test('an admin without the permission sees their own sessions and can end another one', async ({
    page,
  }) => {
    const console = await open(page, '/access/sessions', { ownSessions: ownSessions() });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sessions');
    await expect(page.getByText("Where you're signed in. End any session")).toBeVisible();
    const table = page.getByTestId('sessions.table');
    // Live only, by default: the ended session is not listed.
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(table).toContainText('Chrome on macOS');
    await expect(table).toContainText('Laptop · Passkey');
    await expect(table).toContainText('Safari on iPhone');
    await expect(table).toContainText('Work phone · Authenticator app');
    await expect(table).toContainText('Lagos, NG');
    await expect(table).not.toContainText('Admin');
    await expect(table.getByText('This session')).toHaveCount(1);
    // Nothing of everyone's list was asked for.
    expect(console.sent('GET /admin/v1/admin-sessions')).toHaveLength(0);

    await page.getByTestId('sessions.status').selectOption('any');
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(table).toContainText('Ended · signed out');
    // Only a live session that is not this one can be ended.
    await expect(page.getByTestId('sessions.end')).toHaveCount(1);

    await page.getByTestId('sessions.end').click();
    const dialog = page.getByRole('alertdialog', { name: 'End your session on Safari on iPhone?' });
    await expect(dialog).toContainText('That device is signed out.');
    // No reason is asked for an own session (the API takes none).
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'End session' }).click();
    await expect(page.getByText('Session ended.')).toBeVisible();
    expect(console.sent('DELETE /admin/v1/me/sessions/{session_id}')).toHaveLength(1);
    await expect(table).toContainText('Ended · from another session');
    await expect(page.getByTestId('sessions.end')).toHaveCount(0);
  });

  test('ending an own session carries a key, kept when the answer is lost', async ({ page }) => {
    const console = await open(page, '/access/sessions', { ownSessions: ownSessions() });
    const operation = 'DELETE /admin/v1/me/sessions/{session_id}';
    let lost = true;
    await page.route('**/admin/v1/me/sessions/*', (route) => {
      if (route.request().method() !== 'DELETE' || !lost) return route.fallback();
      lost = false;
      return route.abort();
    });
    const end = async () => {
      await page.getByTestId('sessions.end').click();
      await page
        .getByRole('alertdialog', { name: 'End your session on Safari on iPhone?' })
        .getByRole('button', { name: 'End session' })
        .click();
    };
    const sent = page.waitForRequest(
      (request) => request.method() === 'DELETE' && request.url().includes('/me/sessions/'),
    );
    await end();
    const first = await (await sent).headerValue('idempotency-key');
    expect(first).toMatch(UUID);
    await expect(
      page.getByText("You're offline. Check your connection and try again."),
    ).toBeVisible();
    // The request may have arrived: the same action again carries the same key.
    await end();
    await expect(page.getByText('Session ended.')).toBeVisible();
    expect(console.keys(operation)).toEqual([first]);
  });

  test('"Sign out other sessions" ends them all at once, with a key and no reason', async ({
    page,
  }) => {
    const console = await open(page, '/access/sessions', { ownSessions: ownSessions() });
    await page.getByTestId('sessions.sign-out-others').click();
    const dialog = page.getByRole('alertdialog', { name: 'Sign out your other sessions?' });
    await expect(dialog).toContainText('This session stays signed in.');
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Sign out other sessions' }).click();
    await expect(page.getByText('Other sessions signed out: 1.')).toBeVisible();
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    const keys = console.keys('POST /admin/v1/me/sessions/revoke-others');
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(UUID);
    await expect(page.getByTestId('sessions.table').locator('tbody tr')).toHaveCount(1);
    await expect(page.getByTestId('sessions.only-this')).toBeVisible();

    // Nothing left to end: the API says none, and so does the page.
    await page.getByTestId('sessions.sign-out-others').click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Sign out other sessions' })
      .click();
    await expect(page.getByText('No other session was signed in.')).toBeVisible();
    const both = console.keys('POST /admin/v1/me/sessions/revoke-others');
    expect(both).toHaveLength(2);
    expect(both[1]).not.toBe(both[0]);
  });

  test('with one session only, the page says so', async ({ page }) => {
    await open(page, '/access/sessions');
    await expect(page.getByTestId('sessions.only-this')).toHaveText(
      'Only this session is signed in.',
    );
    await expect(page.getByText('Sessions lock after 30 minutes idle.')).toBeVisible();
  });

  test('a list that does not load says so, with Try again', async ({ page }) => {
    const console = await open(page, '/access/sessions');
    console.answer('GET /admin/v1/me/sessions', () => problem(500, 'internal'));
    await page.reload();
    await expect(page.getByRole('heading', { name: "The sessions didn't load." })).toBeVisible();
    console.answer('GET /admin/v1/me/sessions', (_body, state) => ({
      status: 200,
      json: { items: state.ownSessions.map((item) => ({ ...item, is_current: true })) },
    }));
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('sessions.table')).toBeVisible();
  });
});

test.describe("everyone's sessions", () => {
  const superAdmin = (change: Partial<Omit<FakeState, 'calls'>> = {}) => ({
    permissions: SUPER,
    adminSessions: everyone(),
    ...change,
  });

  test('the list is behind "Confirm it\'s you": a wrong code is refused, the right one opens it', async ({
    page,
  }) => {
    const console = await open(page, '/access/sessions', superAdmin({ recentlyVerified: false }));
    await expect(page.getByText("Confirm it's you to see everyone's sessions")).toBeVisible();
    await expect(page.getByTestId('sessions.table')).toHaveCount(0);
    await page.getByTestId('sessions.confirm').click();
    await expect(stepUp(page)).toContainText(
      "Needed to see everyone's sessions. You won't be asked again for 10 minutes.",
    );
    // A password is never offered here.
    await expect(stepUp(page).getByLabel(/password/i)).toHaveCount(0);
    await confirmWithCode(page, '000000');
    await expect(stepUp(page)).toContainText("That code didn't work.");
    await confirmWithCode(page);
    await expect(stepUp(page)).toHaveCount(0);
    await expect(page.getByTestId('sessions.table').locator('tbody tr')).toHaveCount(3);
    expect(console.sent('POST /admin/v1/auth/step-up')).toEqual([
      { factor_id: totpFactor().id, code: '000000' },
      { factor_id: totpFactor().id, code: GOOD_CODE },
    ]);
  });

  test('the status filter is sent to the API, live by default', async ({ page }) => {
    const console = await open(page, '/access/sessions', superAdmin());
    const table = page.getByTestId('sessions.table');
    await expect(page.getByTestId('sessions.status')).toHaveValue('live');
    await expect(table.locator('tbody tr')).toHaveCount(3);
    const asked = () =>
      console.state.calls
        .filter((call) => call.method === 'GET' && call.path === '/admin/v1/admin-sessions')
        .map((call) => new URLSearchParams(call.query).get('status'));
    expect(asked().at(-1)).toBe('live');

    await page.getByTestId('sessions.status').selectOption('idle');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await expect(table).toContainText('Locked (idle)');
    expect(asked().at(-1)).toBe('idle');

    await page.getByTestId('sessions.status').selectOption('revoked');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await expect(table).toContainText('Ended · password changed');

    await page.getByTestId('sessions.status').selectOption('any');
    await expect(table.locator('tbody tr')).toHaveCount(5);
    expect(asked().at(-1)).toBeNull();
  });

  test('rows say whose they are, how they stand, and what can be done', async ({ page }) => {
    await open(page, '/access/sessions', superAdmin());
    const table = page.getByTestId('sessions.table');
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await page.getByTestId('sessions.status').selectOption('any');
    await expect(table.locator('tbody tr')).toHaveCount(5);
    // "You", or the admin's name and masked e-mail; never the id or the address.
    await expect(table.getByText('You', { exact: true })).toHaveCount(2);
    await expect(table.getByText('Bola Admin')).toHaveCount(3);
    await expect(table.getByText('b***@example.com')).toHaveCount(3);
    await expect(table).not.toContainText(OTHER_ADMIN_ID);
    await expect(table).toContainText('Edge on Windows');
    await expect(table).toContainText('198.51.100.9');
    await expect(table).toContainText('London, GB');
    await expect(table).toContainText('Locked (idle)');
    await expect(table).toContainText('Recovery code');
    await expect(table).toContainText('Ended · password changed');
    await expect(table.getByText('This session')).toHaveCount(1);
    // End: the two live sessions that are not this one. An idle or ended one cannot be ended.
    await expect(page.getByTestId('sessions.end')).toHaveCount(2);
    // End all: on every row of another admin.
    await expect(page.getByTestId('sessions.end-all')).toHaveCount(3);

    await page.getByTestId('sessions.only-admin').last().click();
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(page.getByText("Showing one admin's sessions.")).toBeVisible();
    await page.getByTestId('sessions.show-everyone').click();
    await expect(table.locator('tbody tr')).toHaveCount(5);
  });

  test("ending another admin's session needs a reason and a fresh check, then says it is done", async ({
    page,
  }) => {
    const console = await open(page, '/access/sessions', superAdmin());
    console.state.recentlyVerified = false;
    await page.getByRole('button', { name: /^End session: Edge on Windows · London, GB/ }).click();
    const dialog = page.getByRole('alertdialog', { name: 'End this session?' });
    await expect(dialog).toContainText('The admin has to sign in again with a second factor.');
    await expect(dialog).toContainText('Required · shown in the audit log');
    // Nothing promises more than the API does.
    await expect(dialog).not.toContainText(/within seconds|locked out/i);
    const reason = dialog.getByRole('textbox', { name: /Reason/ });
    await reason.fill('abc');
    await dialog.getByRole('button', { name: 'End session' }).click();
    await expect(dialog).toContainText('Reason: write at least 5 characters.');
    expect(console.sent('DELETE /admin/v1/admin-sessions/{session_id}')).toHaveLength(0);

    await reason.fill('Phone reported stolen this evening.');
    await dialog.getByRole('button', { name: 'End session' }).click();
    await expect(stepUp(page)).toContainText('Needed to end this session.');
    // Closing the check leaves the confirmation, with the reason as typed.
    await page.getByTestId('step-up.cancel').click();
    await expect(stepUp(page)).toHaveCount(0);
    await expect(reason).toHaveValue('Phone reported stolen this evening.');
    await expect(page.getByText('Session ended · reason logged')).toHaveCount(0);

    await dialog.getByRole('button', { name: 'End session' }).click();
    await confirmWithCode(page);
    await expect(page.getByText('Session ended · reason logged')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    const sent = console.sent('DELETE /admin/v1/admin-sessions/{session_id}');
    expect(sent.at(-1)).toEqual({ reason: 'Phone reported stolen this evening.' });
    for (const key of console.keys('DELETE /admin/v1/admin-sessions/{session_id}')) {
      expect(key).toMatch(UUID);
    }
    // The list is read again: live only, so the ended session is gone.
    await expect(page.getByTestId('sessions.table').locator('tbody tr')).toHaveCount(2);
  });

  test("ending all of an admin's sessions sends the admin and the reason, and counts them", async ({
    page,
  }) => {
    const console = await open(page, '/access/sessions', superAdmin());
    await page.getByTestId('sessions.end-all').first().click();
    const dialog = page.getByRole('alertdialog', { name: "End all of this admin's sessions?" });
    await expect(dialog).toContainText('Every live session of this admin ends.');
    await dialog.getByRole('textbox', { name: /Reason/ }).fill('Laptop lost on the way home.');
    await dialog.getByRole('button', { name: 'End sessions' }).click();
    await expect(page.getByText('1 sessions ended · reason logged')).toBeVisible();
    expect(console.sent('POST /admin/v1/admin-sessions/revoke-all')).toEqual([
      { admin_id: OTHER_ADMIN_ID, reason: 'Laptop lost on the way home.' },
    ]);
    expect(console.keys('POST /admin/v1/admin-sessions/revoke-all')[0]).toMatch(UUID);
  });

  test('a session that had already ended says so and the list is read again', async ({ page }) => {
    const console = await open(page, '/access/sessions', superAdmin());
    console.answer('DELETE /admin/v1/admin-sessions/{session_id}', () =>
      problem(409, 'illegal_state'),
    );
    await page.getByRole('button', { name: /^End session: Edge on Windows/ }).click();
    const dialog = page.getByRole('alertdialog', { name: 'End this session?' });
    await dialog.getByRole('textbox', { name: /Reason/ }).fill('Looks wrong to me.');
    const before = console.sent('GET /admin/v1/admin-sessions').length;
    await dialog.getByRole('button', { name: 'End session' }).click();
    await expect(page.getByText('That has already changed.')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect
      .poll(() => console.sent('GET /admin/v1/admin-sessions').length)
      .toBeGreaterThan(before);
  });

  test('an admin who may see but not end has no End buttons', async ({ page }) => {
    await open(page, '/access/sessions', superAdmin({ permissions: ['admins.manage'] }));
    await expect(page.getByTestId('sessions.table').locator('tbody tr')).toHaveCount(3);
    // Their own other session can still be ended; nobody else's.
    await expect(page.getByTestId('sessions.end')).toHaveCount(1);
    await expect(page.getByTestId('sessions.end-all')).toHaveCount(0);
  });
});

test.describe('the next admin in this tab', () => {
  test("everyone's sessions are not shown again before a fresh check", async ({ page }) => {
    const console = await open(page, '/access/sessions', {
      permissions: SUPER,
      adminSessions: everyone(),
      factors: [totpFactor()],
    });
    await expect(page.getByTestId('sessions.table')).toContainText('Edge on Windows');
    // Sign out, and sign in again without a reload: the tab stays as it was.
    await page.evaluate(() => {
      history.pushState({}, '', '/account/security');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await page.getByTestId('security.sign-out').click();
    await expect(page).toHaveURL(/\/signed-out/);
    // The next admin's sign-in is old enough that the list needs a fresh check.
    // The answer is held back, so what the page shows meanwhile is what it kept.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    console.answer('GET /admin/v1/admin-sessions', async () => {
      await held;
      return problem(403, 'reauth_required', { permission: 'admins.manage' });
    });
    await page.getByTestId('signed-out.sign-in').click();
    await page.getByTestId('sign-in.email').fill('ada@console.test');
    await page.getByTestId('sign-in.password').fill(GOOD_PASSWORD);
    await page.getByTestId('sign-in.submit').click();
    await page.getByTestId('mfa.code').fill(GOOD_CODE);
    await page.getByTestId('mfa.confirm').click();
    // Sign-in lands on the first page this admin may open (none of Overview's permissions).
    await expect(page).toHaveURL(/\/access\/approvals$/);
    await page.evaluate(() => {
      history.pushState({}, '', '/access/sessions');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sessions');
    await expect.poll(() => console.sent('GET /admin/v1/admin-sessions').length).toBeGreaterThan(1);
    await expect(page.getByTestId('sessions.table')).toHaveCount(0);
    await expect(page.getByText('Edge on Windows')).toHaveCount(0);
    release();
    await expect(page.getByText("Confirm it's you to see everyone's sessions")).toBeVisible();
    await expect(page.getByTestId('sessions.table')).toHaveCount(0);
  });
});

test.describe("confirm it's you", () => {
  const stale = (change: Partial<Omit<FakeState, 'calls'>> = {}) => ({
    permissions: SUPER,
    adminSessions: everyone(),
    recentlyVerified: false,
    ...change,
  });
  const ask = async (page: Page) => {
    await page.getByTestId('sessions.confirm').click();
    await expect(stepUp(page)).toBeVisible();
  };

  test('with more than one authenticator app, the admin says which one the code is from', async ({
    page,
  }) => {
    const second = totpFactor({ id: '44444444-4444-4444-8444-444444444444', label: 'Tablet' });
    const console = await open(
      page,
      '/access/sessions',
      stale({ factors: [totpFactor(), second] }),
    );
    await ask(page);
    await expect(page.getByTestId('step-up.passkey')).toHaveCount(0);
    await page.getByTestId('step-up.factor').selectOption({ label: 'Tablet' });
    await confirmWithCode(page);
    await expect(stepUp(page)).toHaveCount(0);
    expect(console.sent('POST /admin/v1/auth/step-up')).toEqual([
      { factor_id: second.id, code: GOOD_CODE },
    ]);
  });

  test('a cancelled passkey prompt says so and the code still works', async ({ page }) => {
    await cancelPasskeyPrompts(page);
    await open(page, '/access/sessions', stale());
    await ask(page);
    await page.getByTestId('step-up.passkey').click();
    await expect(stepUp(page).getByRole('alert')).toContainText('Passkey cancelled.');
    await confirmWithCode(page);
    await expect(page.getByTestId('sessions.table')).toBeVisible();
  });

  test('a passkey the API refuses says to use another method', async ({ page }) => {
    await addPasskeyDevice(page);
    const console = await open(page, '/access/sessions', stale());
    console.answer('POST /admin/v1/auth/step-up/webauthn/options', () =>
      problem(422, 'code_wrong'),
    );
    await ask(page);
    await page.getByTestId('step-up.passkey').click();
    await expect(stepUp(page).getByRole('alert')).toContainText("This passkey can't be used.");
  });

  test('too many wrong codes pause the dialog until the time the API gives', async ({ page }) => {
    const console = await open(page, '/access/sessions', stale());
    const until = new Date(Date.now() + 15 * 60_000).toISOString();
    console.answer('POST /admin/v1/auth/step-up', () => problem(423, 'locked', { until }));
    await ask(page);
    await confirmWithCode(page, '000000');
    await expect(stepUp(page).getByRole('alert')).toContainText('Too many tries. Try again at');
    await expect(page.getByTestId('step-up.confirm')).toBeDisabled();
    await expect(page.getByTestId('step-up.passkey')).toBeDisabled();
    // Cancel still works.
    await page.getByTestId('step-up.cancel').click();
    await expect(stepUp(page)).toHaveCount(0);
  });

  test('an admin with no method this browser can use is offered a fresh sign-in', async ({
    page,
  }) => {
    await open(
      page,
      '/access/sessions',
      stale({ factors: [passkeyFactor()], passkeysEnabled: false }),
    );
    await ask(page);
    await expect(stepUp(page)).toContainText('Sign in again to do this');
    await expect(page.getByTestId('step-up.code')).toHaveCount(0);
    await expect(page.getByTestId('step-up.passkey')).toHaveCount(0);
    await page.getByTestId('step-up.sign-in-again').click();
    await expect(page).toHaveURL(/\/sign-in\?next=%2Faccess%2Fsessions$/);
  });
});

test.describe('idle warning and lock', () => {
  const MINUTE = 60_000;
  const start = async (page: Page, change: Partial<Omit<FakeState, 'calls'>> = {}) => {
    await page.clock.install();
    return open(page, '/overview', change);
  };

  test('"Still there?" comes before the idle expiry; "Stay signed in" moves it on', async ({
    page,
  }) => {
    const console = await start(page);
    await forwardClock(page, 27 * MINUTE);
    await expect(page.getByTestId('idle.warning')).toHaveCount(0);
    await forwardClock(page, 1 * MINUTE + 10_000);
    const warning = page.getByTestId('idle.warning');
    await expect(warning).toContainText('Still there?');
    await expect(warning).toContainText(
      "You'll be signed out in 2 minutes because the console has been idle.",
    );
    // No draft is promised: the console keeps none.
    await expect(warning).not.toContainText(/draft|note/i);
    await expect(page.getByTestId('idle.stay')).toBeFocused();
    await forwardClock(page, 40_000);
    await expect(page.getByTestId('idle.left')).toHaveText('1 minute');
    await forwardClock(page, 20_000);
    await expect(page.getByTestId('idle.left')).toHaveText('less than a minute');

    const before = console.sent('POST /admin/v1/auth/keep-alive').length;
    await page.getByTestId('idle.stay').click();
    await expect(warning).toHaveCount(0);
    expect(console.sent('POST /admin/v1/auth/keep-alive')).toHaveLength(before + 1);
  });

  test("a computer clock that runs fast does not warn early: the clock is the API's", async ({
    page,
  }) => {
    // The computer says it is ten minutes later than the API does.
    await page.clock.install({ time: Date.now() + 10 * MINUTE });
    await open(page, '/overview');
    await forwardClock(page, 20 * MINUTE);
    // By the computer's clock the session would be idle now. By the API's, 10 minutes are left.
    await expect(page.getByTestId('idle.warning')).toHaveCount(0);
    await expect(page.getByTestId('idle.locked')).toHaveCount(0);
    await forwardClock(page, 7 * MINUTE);
    await expect(page.getByTestId('idle.warning')).toHaveCount(0);
    await forwardClock(page, 1 * MINUTE + 10_000);
    await expect(page.getByTestId('idle.warning')).toContainText('in 2 minutes');
  });

  test('activity is reported at most once a minute, and never while the warning is up', async ({
    page,
  }) => {
    const console = await start(page);
    const sent = () => console.sent('POST /admin/v1/auth/keep-alive').length;
    await page.getByRole('heading', { level: 1 }).click();
    await expect.poll(sent).toBe(1);
    await page.getByRole('heading', { level: 1 }).click();
    await page.keyboard.press('Shift');
    expect(sent()).toBe(1);
    await forwardClock(page, 61_000);
    await page.keyboard.press('Shift');
    await expect.poll(sent).toBe(2);
  });

  test('another tab kept the session alive: no warning here', async ({ page }) => {
    const console = await start(page);
    // As a keep-alive from another tab would: the expiry on the API moved on.
    console.state.idleExpiresAt += 20 * MINUTE;
    await forwardClock(page, 28 * MINUTE + 10_000);
    await expect.poll(() => console.sent('GET /admin/v1/me').length).toBeGreaterThan(1);
    await expect(page.getByTestId('idle.warning')).toHaveCount(0);
  });

  test('the idle expiry locks the page where it is; "Sign in again" comes back to it', async ({
    page,
  }) => {
    const console = await start(page);
    await page.goto('/account/preferences');
    // The page keeps the API's clock from each answer's Date header. An answer stamped before
    // the clock moves but read after it would set that clock 28 minutes behind, and the warning
    // would never come: move the clock only once the page is up and every answer is read.
    await expect(page.getByTestId('preferences.theme')).toBeVisible();
    await console.settled();
    await forwardClock(page, 28 * MINUTE + 10_000);
    await expect(page.getByTestId('idle.warning')).toBeVisible();
    // Nothing is pressed: the API locks the session.
    console.state.ended = 'idle';
    await forwardClock(page, 2 * MINUTE);
    const lock = page.getByTestId('idle.locked');
    await expect(lock).toContainText('Locked for inactivity');
    await expect(lock).toContainText('You were idle for 30 minutes. Sign in again to carry on.');
    await expect(page.getByTestId('idle.warning')).toHaveCount(0);
    await expect(page).toHaveURL(/\/account\/preferences$/);
    await expect(page.locator('html')).toHaveAttribute('data-console-locked', 'true');
    // Escape does not open the page again.
    await page.keyboard.press('Escape');
    await expect(lock).toBeVisible();
    await page.getByTestId('idle.sign-in').click();
    await expect(page).toHaveURL(/\/sign-in\?next=%2Faccount%2Fpreferences$/);
    await expect(page.locator('html')).not.toHaveAttribute('data-console-locked', 'true');
  });

  test('a request the API refuses as idle locks the page in place', async ({ page }) => {
    const console = await open(page, '/access/sessions', {
      permissions: SUPER,
      adminSessions: everyone(),
    });
    await expect(page.getByTestId('sessions.table')).toBeVisible();
    console.state.ended = 'idle';
    // Any request finds out: here, the list read again with another filter.
    await page.getByTestId('sessions.status').selectOption('any');
    await expect(page.getByTestId('idle.locked')).toBeVisible();
    await expect(page).toHaveURL(/\/access\/sessions$/);
  });

  test('a page opened with an idle session goes to sign-in and back', async ({ page }) => {
    await mockSystem(page);
    await fakeConsoleApi(page, { ended: 'idle' });
    await page.goto('/access/sessions');
    await expect(page).toHaveURL(/\/sign-in\?next=%2Faccess%2Fsessions$/);
  });

  test('"Sign out now" signs out', async ({ page }) => {
    const console = await start(page);
    await forwardClock(page, 28 * MINUTE + 10_000);
    await page.getByTestId('idle.sign-out').click();
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out$/);
    expect(console.sent('POST /admin/v1/auth/sign-out')).toHaveLength(1);
  });

  test('"Stay signed in" that fails says so', async ({ page }) => {
    const console = await start(page);
    await forwardClock(page, 28 * MINUTE + 10_000);
    console.answer('POST /admin/v1/auth/keep-alive', () => problem(503, 'dependency_unavailable'));
    await page.getByTestId('idle.stay').click();
    await expect(page.getByTestId('idle.stay-failed')).toHaveText(
      "We couldn't keep you signed in. Try again.",
    );
    await expect(page.getByTestId('idle.warning')).toBeVisible();
  });

  test('near the absolute end the console says the session is ending, and then that it ended', async ({
    page,
  }) => {
    const now = Date.now();
    // Keep-alive has nothing left to give: the idle expiry is the absolute end.
    await start(page, { idleExpiresAt: now + 10 * MINUTE, expiresAt: now + 10 * MINUTE });
    await forwardClock(page, 8 * MINUTE + 10_000);
    const ending = page.getByTestId('idle.ending');
    await expect(ending).toContainText('This session is ending');
    await expect(ending).toContainText('This one ends in 2 minutes. Save your work');
    await expect(page.getByTestId('idle.stay')).toHaveCount(0);
    await ending.getByRole('button', { name: 'Close' }).click();
    await expect(ending).toHaveCount(0);
    await forwardClock(page, 2 * MINUTE);
    await expect(page).toHaveURL(/\/signed-out\?reason=session-ended$/);
  });

  test('with no warning setting, nothing warns', async ({ page }) => {
    await start(page, { idleWarningMinutes: null });
    await forwardClock(page, 29 * MINUTE);
    await expect(page.getByTestId('idle.warning')).toHaveCount(0);
  });
});

test.describe('a session ended elsewhere', () => {
  test('the stream says so and the tab leaves at once', async ({ page }) => {
    await open(page, '/overview', { streamEvents: ['session.revoked'] }).catch(() => undefined);
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out-elsewhere$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Signed out from another device',
    );
  });

  test('with the stream down, the session is read every 30 seconds instead', async ({ page }) => {
    await page.clock.install();
    const console = await open(page, '/overview');
    const reads = console.sent('GET /admin/v1/me').length;
    console.state.ended = 'revoked';
    await forwardClock(page, 31_000);
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out-elsewhere$/);
    expect(console.sent('GET /admin/v1/me').length).toBeGreaterThan(reads);
  });

  test('signing out here is not shown as "signed out elsewhere"', async ({ page }) => {
    const console = await open(page, '/account/security');
    // The API announces the end of this session on the stream as well.
    console.state.streamEvents = ['session.revoked'];
    await page.getByTestId('security.sign-out').click();
    await expect(page).toHaveURL(/\/signed-out\?reason=signed-out$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You're signed out");
  });
});

test.describe('accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    for (const width of WIDTHS) {
      test(`sessions, its dialogs and the idle states have no axe violations in ${theme} at ${width} px`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.clock.install();
        const console = await open(
          page,
          '/access/sessions',
          { permissions: SUPER, adminSessions: everyone(), recentlyVerified: false },
          theme,
        );
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('sessions.confirm').click();
        await expect(stepUp(page)).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await confirmWithCode(page, '000000');
        await expect(stepUp(page)).toContainText("That code didn't work.");
        expect(await violations(page)).toEqual([]);
        await confirmWithCode(page);
        await expect(page.getByTestId('sessions.table')).toBeVisible();
        await page.getByTestId('sessions.status').selectOption('any');
        await expect(page.getByTestId('sessions.table')).toContainText('Locked (idle)');
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('sessions.end').last().click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();

        await forwardClock(page, 28 * 60_000 + 10_000);
        await expect(page.getByTestId('idle.warning')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        console.state.ended = 'idle';
        await forwardClock(page, 2 * 60_000);
        await expect(page.getByTestId('idle.locked')).toBeVisible();
        expect(await violations(page)).toEqual([]);
      });
    }
  }
});
