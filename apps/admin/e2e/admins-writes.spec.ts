import { expect, test, type Page } from '@playwright/test';
import {
  ADMIN_WRITES,
  INVITED_ID,
  SENT_APPROVAL_ID,
  adminDetail,
  adminRows,
  answerAdminWrites,
  answerAdmins,
  type AdminWriteOp,
} from './support/admins';
import { answerApprovals } from './support/approvals';
import { answerAudit } from './support/audit';
import { violations } from './support/axe';
import {
  ADMIN_ID,
  GOOD_CODE,
  OTHER_ADMIN_ID,
  fakeConsoleApi,
  problem,
  type Answer,
  type FakeConsole,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';
import { ROLE, THIRD_ADMIN_ID, answerRbac, roles } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A08, the writes (MOD-01-ADM-06b): invite, change names, send an invitation again,
// suspend, reactivate, deactivate, reset sign-in methods and unlock. Each is sent once, with
// "Confirm it's you" and an idempotency key; all but a plain unlock are requests for a second
// admin. `/admin/v1` is answered by `support/console-api.ts` and `support/admins.ts`.
test.use({ timezoneId: 'Africa/Lagos' });

const MANAGER = ['admins.read', 'roles.read', 'audit.read', 'admins.manage', 'admins.unlock'];
const READER = ['admins.read', 'roles.read', 'audit.read'];
const REASON = 'Agreed with the support lead today';

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  writes: Parameters<typeof answerAdminWrites>[1] = {},
  before?: (console: FakeConsole) => void,
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MANAGER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerAudit(console);
  answerAdmins(console);
  answerAdminWrites(console, writes);
  before?.(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const detailPath = (id: string) => `/access/admins/${id}`;

/** Opens an action's dialog, writes the reason and sends it. */
const act = async (page: Page, op: AdminWriteOp, reason = REASON) => {
  await page.getByTestId(`admin.action.${op}`).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('textbox', { name: /Reason|How you checked/ }).fill(reason);
  await dialog.getByRole('button', { name: /Send for approval|^Unlock$/ }).click();
  return dialog;
};

/** One request accepted, sent with one key: the page shows it, with a link to it. */
const expectSentOnce = async (page: Page, console: FakeConsole, op: AdminWriteOp) => {
  await expect(page.getByTestId('rbac.sent')).toContainText('Sent for approval');
  await expect(page.getByTestId('rbac.view-request')).toHaveAttribute(
    'href',
    `/access/approvals/${SENT_APPROVAL_ID}`,
  );
  expect(console.keys(ADMIN_WRITES[op])).toHaveLength(1);
};

const toast = (page: Page) => page.getByRole('region', { name: 'Notifications' });

test.describe('invite', () => {
  test('the list offers "Invite an admin" only with admins.manage', async ({ page }) => {
    await open(page, '/access/admins');
    await page.getByTestId('admins.invite-action').click();
    await expect(page).toHaveURL(/\/access\/admins\/invite$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invite an admin');
  });

  test('without admins.manage the list has no invite and the page says why', async ({ page }) => {
    await open(page, '/access/admins', { permissions: READER });
    await expect(page.getByTestId('admins.table')).toBeVisible();
    await expect(page.getByTestId('admins.invite-action')).toHaveCount(0);
    await page.goto('/access/admins/invite');
    await expect(page.getByTestId('invite.denied')).toContainText('admins.manage');
  });

  test('lists every field to fix, then sends the invite once', async ({ page }) => {
    const console = await open(page, '/access/admins/invite');
    await page.getByTestId('invite.send').click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toContainText('Fields that need fixing: 5');
    // P-1080 (TRX-856): the summary takes focus and is read once, not also as an alert.
    await expect(summary).toBeFocused();
    await expect(summary).not.toHaveAttribute('role', 'alert');
    await expect(summary).toContainText('Work email: enter a valid email address.');
    await expect(summary).toContainText('Roles: choose at least one role.');
    expect(console.sent(ADMIN_WRITES.invite)).toHaveLength(0);

    await page.getByTestId('invite.full').fill('Ngozi Example');
    await page.getByTestId('invite.display').fill('Ngozi');
    await page.getByTestId('invite.email').fill('ngozi@console.test');
    await page.getByTestId('invite.roles').getByLabel('Badge and media reviewer').check();
    await page.getByTestId('rbac.reason').fill(REASON);
    // An archived role is never offered.
    await expect(page.getByTestId('invite.roles').getByLabel('Ghana reviewer')).toHaveCount(0);
    await page.getByTestId('invite.send').click();

    await expectSentOnce(page, console, 'invite');
    expect(console.sent(ADMIN_WRITES.invite)).toEqual([
      {
        full_name: 'Ngozi Example',
        display_name: 'Ngozi',
        email: 'ngozi@console.test',
        roles: [{ role_id: ROLE.reviewer, scope_kind: 'global' }],
        reason: REASON,
      },
    ]);
    await expect(page.getByTestId('invite.send')).toHaveCount(0);
  });

  test('asks "Confirm it\'s you" once and sends again with the same key', async ({ page }) => {
    const console = await open(page, '/access/admins/invite', { recentlyVerified: false });
    await page.getByTestId('invite.full').fill('Ngozi Example');
    await page.getByTestId('invite.display').fill('Ngozi');
    await page.getByTestId('invite.email').fill('ngozi@console.test');
    await page.getByTestId('invite.roles').getByLabel('Super admin').check();
    await page.getByTestId('invite.ends.super_admin').fill('2027-01-31');
    await page.getByTestId('rbac.reason').fill(REASON);
    await page.getByTestId('invite.send').click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to invite an admin.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
    const keys = console.keys(ADMIN_WRITES.invite);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  /** Fills everything but the roles. */
  const fillPerson = async (page: Page) => {
    await page.getByTestId('invite.full').fill('Ngozi Example');
    await page.getByTestId('invite.display').fill('Ngozi');
    await page.getByTestId('invite.email').fill('ngozi@console.test');
    await page.getByTestId('rbac.reason').fill(REASON);
  };

  test('limits a role to a scope and an end, as "Grant a role" does', async ({ page }) => {
    const console = await open(page, '/access/admins/invite');
    await fillPerson(page);
    await expect(page.getByTestId('invite.limit.reviewer')).toHaveCount(0);
    await page.getByTestId('invite.roles').getByLabel('Badge and media reviewer').check();
    await page.getByTestId('invite.roles').getByLabel('Lagos night reviewer').check();
    const limit = page.getByTestId('invite.limit.reviewer');
    await expect(limit.getByRole('radio', { name: 'Everywhere' })).toBeChecked();
    await limit.getByRole('radio', { name: 'Country' }).check();
    await page.getByTestId('invite.value.reviewer').fill('ng');
    await page.getByTestId('invite.ends.reviewer').fill('2027-01-31');
    await page.getByTestId('invite.send').click();

    await expectSentOnce(page, console, 'invite');
    expect(console.sent(ADMIN_WRITES.invite)[0]).toMatchObject({
      roles: [
        {
          role_id: ROLE.reviewer,
          scope_kind: 'country',
          scope_value: 'NG',
          expires_at: '2027-01-31T23:59:59.000Z',
        },
        { role_id: ROLE.lagos, scope_kind: 'global' },
      ],
    });
  });

  test("offers only the scopes the role's permissions allow", async ({ page }) => {
    await open(page, '/access/admins/invite', {}, {}, (console) => {
      // A reviewer holding only users.read: global, country and city, no queue.
      console.answer('GET /admin/v1/roles/{role_id}', (_body, _state, path) => ({
        status: 200,
        json: {
          ...roles().find((role) => path.endsWith(role.id)),
          permissions: [{ key: 'users.read', allowed_scopes: ['global', 'country', 'city'] }],
        },
      }));
    });
    await page.getByTestId('invite.roles').getByLabel('Badge and media reviewer').check();
    const limit = page.getByTestId('invite.limit.reviewer');
    await expect(limit.getByRole('radio', { name: 'City' })).toBeEnabled();
    await expect(limit.getByRole('radio', { name: 'Queue' })).toBeDisabled();
  });

  test('names the role of each limit to fix, and drops a limit with its role', async ({ page }) => {
    const console = await open(page, '/access/admins/invite');
    await fillPerson(page);
    await page.getByTestId('invite.roles').getByLabel('Badge and media reviewer').check();
    await page.getByTestId('invite.limit.reviewer').getByRole('radio', { name: 'Queue' }).check();
    await page.getByTestId('invite.send').click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toContainText('Badge and media reviewer – Queue: choose one.');
    expect(console.sent(ADMIN_WRITES.invite)).toHaveLength(0);

    // Unticked and ticked again, the role starts over: everywhere.
    const box = page.getByRole('checkbox', { name: 'Badge and media reviewer' });
    await box.uncheck();
    await expect(page.getByTestId('invite.limit.reviewer')).toHaveCount(0);
    await box.check();
    await page.getByTestId('invite.send').click();
    await expectSentOnce(page, console, 'invite');
    expect(console.sent(ADMIN_WRITES.invite)[0]).toMatchObject({
      roles: [{ role_id: ROLE.reviewer, scope_kind: 'global' }],
    });
  });

  test('needs an end on Super admin while someone else holds it (rule 5)', async ({ page }) => {
    const console = await open(page, '/access/admins/invite');
    await fillPerson(page);
    await page.getByTestId('invite.roles').getByLabel('Super admin').check();
    await expect(page.getByTestId('invite.limit.super_admin')).toContainText(
      'Someone else holds Super admin, so a second grant must end soon.',
    );
    await page.getByTestId('invite.send').click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText(
      "Super admin – Ends: a second super admin's grant needs an end date.",
    );
    expect(console.sent(ADMIN_WRITES.invite)).toHaveLength(0);
  });

  for (const [name, answer, text] of [
    ['an address in use', problem(409, 'duplicate'), 'An admin already has this email address.'],
    [
      'a scope the API refuses',
      problem(422, 'validation', { errors: [{ path: 'scope_value', code: 'not_allowed' }] }),
      "A role can't be limited that way",
    ],
    [
      "a second super admin's end too late",
      problem(422, 'validation', { errors: [{ path: 'expires_at', code: 'out_of_range' }] }),
      'so this one must end sooner',
    ],
    [
      'a role at its holder limit',
      problem(409, 'illegal_state', { limit: 2, used: 2 }),
      'This role has as many holders as it allows (2 of 2).',
    ],
    [
      'an address off the staff domains',
      problem(422, 'validation', { errors: [{ path: 'email', code: 'not_allowed' }] }),
      "This address isn't on a staff domain. Use their work email.",
    ],
  ] as [string, Answer, string][]) {
    test(`says so for ${name}`, async ({ page }) => {
      await open(page, '/access/admins/invite', {}, { refuse: { invite: answer } });
      await page.getByTestId('invite.full').fill('Ngozi Example');
      await page.getByTestId('invite.display').fill('Ngozi');
      await page.getByTestId('invite.email').fill('ngozi@elsewhere.test');
      await page.getByTestId('invite.roles').getByLabel('Badge and media reviewer').check();
      await page.getByTestId('rbac.reason').fill(REASON);
      await page.getByTestId('invite.send').click();
      await expect(page.getByTestId('invite.refusal')).toContainText(text);
      await expect(page.getByTestId('rbac.sent')).toHaveCount(0);
    });
  }
});

test.describe("an admin's actions", () => {
  test('offers what the status allows, and nothing on your own account', async ({ page }) => {
    await open(page, detailPath(OTHER_ADMIN_ID));
    const actions = page.getByTestId('admin.actions');
    await expect(actions.getByRole('button')).toHaveText([
      'Change names',
      'Suspend',
      'Deactivate',
      'Reset sign-in methods',
      'Unlock sign-in',
    ]);
    await page.goto(detailPath(THIRD_ADMIN_ID));
    await expect(actions.getByRole('button')).toHaveText([
      'Change names',
      'Reactivate',
      'Deactivate',
      'Reset sign-in methods',
    ]);
    await page.goto(detailPath(INVITED_ID));
    await expect(actions.getByRole('button')).toHaveText([
      'Change names',
      'Send invitation again',
      'Deactivate',
    ]);
    await page.goto(detailPath(ADMIN_ID));
    await expect(page.getByTestId('admin.badges')).toBeVisible();
    await expect(page.getByTestId('admin.actions')).toHaveCount(0);
  });

  test('a reader sees no action', async ({ page }) => {
    await open(page, detailPath(OTHER_ADMIN_ID), { permissions: READER });
    await expect(page.getByTestId('admin.badges')).toBeVisible();
    await expect(page.getByTestId('admin.actions')).toHaveCount(0);
  });

  for (const [op, id, verb] of [
    ['suspend', OTHER_ADMIN_ID, 'suspend'],
    ['reactivate', THIRD_ADMIN_ID, 'reactivate'],
    ['deactivate', OTHER_ADMIN_ID, 'deactivate'],
    ['resend', INVITED_ID, 'resend-invite'],
  ] as const) {
    test(`${op} sends a request with the reason, once`, async ({ page }) => {
      const console = await open(page, detailPath(id));
      await act(page, op);
      await expectSentOnce(page, console, op);
      expect(console.sent(ADMIN_WRITES[op])).toEqual([{ reason: REASON }]);
      const call = console.state.calls.find((item) => item.path.endsWith(`/${verb}`));
      expect(call?.path).toBe(`/admin/v1/admins/${id}/${verb}`);
    });
  }

  test('deactivating warns what it ends', async ({ page }) => {
    await open(page, detailPath(OTHER_ADMIN_ID));
    await page.getByTestId('admin.action.deactivate').click();
    await expect(page.getByRole('alertdialog')).toContainText(
      'This ends their sessions and removes their roles and sign-in methods.',
    );
  });

  test('resetting sign-in methods asks how you checked, for a super admin to approve', async ({
    page,
  }) => {
    const console = await open(page, detailPath(OTHER_ADMIN_ID));
    await page.getByTestId('admin.action.reset_mfa').click();
    await expect(page.getByRole('alertdialog')).toContainText(
      'Only a super admin other than you can approve this.',
    );
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    const dialog = await act(page, 'reset_mfa', 'Video call, matched to the staff photo');
    await expect(dialog).toBeHidden();
    await expectSentOnce(page, console, 'reset_mfa');
    expect(console.sent(ADMIN_WRITES.reset_mfa)).toEqual([
      { reason: 'Video call, matched to the staff photo' },
    ]);
  });

  test('changing names sends only the name that changed', async ({ page }) => {
    const console = await open(page, detailPath(OTHER_ADMIN_ID));
    await page.getByTestId('admin.action.update').click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('textbox', { name: 'Reason' }).fill(REASON);
    await dialog.getByRole('button', { name: 'Send for approval' }).click();
    await expect(dialog).toContainText('Change at least one of the names.');
    expect(console.sent(ADMIN_WRITES.update)).toHaveLength(0);

    await page.getByTestId('admin.names.display').fill('Bola A');
    await dialog.getByRole('button', { name: 'Send for approval' }).click();
    await expectSentOnce(page, console, 'update');
    expect(console.sent(ADMIN_WRITES.update)).toEqual([{ display_name: 'Bola A', reason: REASON }]);
  });

  test('asks "Confirm it\'s you" once and sends again with the same key', async ({ page }) => {
    const console = await open(page, detailPath(OTHER_ADMIN_ID), { recentlyVerified: false });
    await act(page, 'suspend');
    await expect(page.getByTestId('step-up')).toContainText('Needed to suspend an admin.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
    const keys = console.keys(ADMIN_WRITES.suspend);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  for (const [name, op, id, answer, text] of [
    [
      'the last super admin',
      'suspend',
      OTHER_ADMIN_ID,
      problem(409, 'illegal_state', { cause: 'last_super_admin' }),
      'This is the last active super admin',
    ],
    [
      'the break-glass account',
      'deactivate',
      OTHER_ADMIN_ID,
      problem(409, 'illegal_state', { cause: 'break_glass' }),
      'The break-glass account opens and closes only through break-glass.',
    ],
    [
      'a status that changed meanwhile',
      'reactivate',
      THIRD_ADMIN_ID,
      problem(409, 'illegal_state'),
      "This admin's status has changed.",
    ],
    [
      'an action on your own account or a permission lost meanwhile',
      'suspend',
      OTHER_ADMIN_ID,
      problem(403, 'permission', { permission: 'admins.manage' }),
      "You don't have permission to do this.",
    ],
  ] as [string, AdminWriteOp, string, Answer, string][]) {
    test(`a refusal for ${name} says so`, async ({ page }) => {
      await open(page, detailPath(id), {}, { refuse: { [op]: answer } });
      await act(page, op);
      await expect(toast(page)).toContainText(text);
      await expect(page.getByTestId('rbac.sent')).toHaveCount(0);
    });
  }
});

test.describe('unlock', () => {
  test('with an open incident it is a request for a second admin', async ({ page }) => {
    const console = await open(page, detailPath(OTHER_ADMIN_ID), {}, { unlockAsks: true });
    await page.getByTestId('admin.action.unlock').click();
    await expect(page.getByRole('alertdialog')).toContainText(
      'linked to an open security incident',
    );
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await act(page, 'unlock');
    await expectSentOnce(page, console, 'unlock');
  });

  test('without one it is done at once', async ({ page }) => {
    const bola = adminRows().find((row) => row.id === OTHER_ADMIN_ID);
    const console = await open(page, detailPath(OTHER_ADMIN_ID), {}, {}, (fake) => {
      fake.answer('GET /admin/v1/admins/{admin_id}', () => {
        const detail = adminDetail(bola!);
        return {
          status: 200,
          json: {
            ...detail,
            lock: { ...detail.lock, lock_incident_id: null, incident_open: false },
          },
        };
      });
    });
    await page.getByTestId('admin.action.unlock').click();
    await expect(page.getByRole('alertdialog')).toContainText('This takes effect at once.');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await act(page, 'unlock');
    await expect(toast(page)).toContainText('Bola Admin can sign in again.');
    await expect(page.getByTestId('rbac.sent')).toHaveCount(0);
    expect(console.sent(ADMIN_WRITES.unlock)).toEqual([{ reason: REASON }]);
    expect(console.keys(ADMIN_WRITES.unlock)).toHaveLength(1);
  });

  test('a lock already cleared says so', async ({ page }) => {
    await open(
      page,
      detailPath(OTHER_ADMIN_ID),
      {},
      {
        refuse: { unlock: problem(409, 'illegal_state') },
      },
    );
    await act(page, 'unlock');
    await expect(toast(page)).toContainText("This admin isn't locked any more.");
  });
});

test.describe('P-1021 (X8): a 422 keeps the dialog open', () => {
  const refusedReason = problem(422, 'validation', {
    errors: [{ path: 'reason', code: 'contact_details', message: 'English' }],
  });
  for (const [op, id, label] of [
    ['suspend', OTHER_ADMIN_ID, 'Reason'],
    ['deactivate', OTHER_ADMIN_ID, 'Reason'],
    ['reset_mfa', OTHER_ADMIN_ID, 'How you checked who they are'],
    ['unlock', OTHER_ADMIN_ID, 'Reason'],
    ['resend', INVITED_ID, 'Reason'],
  ] as [AdminWriteOp, string, string][]) {
    test(`P-1021: X8 (b) ${op}: a refused reason is said in the dialog, which keeps it`, async ({
      page,
    }) => {
      await open(page, detailPath(id), {}, { refuse: { [op]: refusedReason } });
      const dialog = await act(page, op);
      await expect(page.getByTestId('admin.reason_refused')).toHaveText(
        `Remove contact details from ${label}.`,
      );
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('textbox', { name: /Reason|How you checked/ })).toHaveValue(
        REASON,
      );
      await expect(page.getByTestId('rbac.sent')).toHaveCount(0);
    });
  }

  test('P-1021: X8 (b) change names: a refused name is said under it, the dialog kept', async ({
    page,
  }) => {
    await open(
      page,
      detailPath(OTHER_ADMIN_ID),
      {},
      {
        refuse: {
          update: problem(422, 'validation', {
            errors: [{ path: 'display_name', code: 'reserved', message: 'English' }],
          }),
        },
      },
    );
    await page.getByTestId('admin.action.update').click();
    const dialog = page.getByRole('alertdialog');
    await page.getByTestId('admin.names.display').fill('Admin');
    await dialog.getByRole('textbox', { name: 'Reason' }).fill(REASON);
    await dialog.getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('admin.names.display')).toHaveAccessibleDescription(
      /That Display name isn.t available\. Try another\./,
    );
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('admin.names.display')).toHaveValue('Admin');
    await expect(dialog.getByRole('textbox', { name: 'Reason' })).toHaveValue(REASON);
  });
});

test.describe('accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`the invite page and an action dialog have no violations in the ${theme} theme`, async ({
      page,
    }) => {
      await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
      await open(page, '/access/admins/invite');
      // A role's limit open, with a value to fix (GAP-MOD01-52).
      await page.getByTestId('invite.roles').getByLabel('Badge and media reviewer').check();
      await page.getByTestId('invite.limit.reviewer').getByRole('radio', { name: 'City' }).check();
      await page.getByTestId('invite.send').click();
      await expect(page.getByTestId('rbac.error-summary')).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.goto(detailPath(OTHER_ADMIN_ID));
      await page.getByTestId('admin.action.deactivate').click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
      await page.getByTestId('admin.action.update').click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });
  }
});
