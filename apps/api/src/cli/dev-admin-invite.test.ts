import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { adminAuditLog, adminSessions, adminUserRoles, adminUsers } from '@1minitman/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { createApp } from '../app';
import {
  createAdminAccess,
  createMemorySignInState,
  createPasskeyVerifier,
} from '../modules/admin-access';
import { createAdminGuards } from '../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../platform/crypto';
import { testAppDeps } from '../platform/observability/test-support';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../platform/rate-limit';
import {
  enrolmentNotes,
  isTestAddress,
  nonLocalDatabase,
  runDevAdminInvite,
  type Io,
  reportedEnvRefusal,
} from './dev-admin-invite';

const url = process.env.ADMIN_DATABASE_URL;

/** Captures what the command prints. */
const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l) };
  return { io, out, err };
};

describe('dev-admin-invite enrolment notes (P-0101)', () => {
  test('nothing to say when both settings are present', () => {
    expect(
      enrolmentNotes({ FIELD_ENCRYPTION_KEY: 'k', ADMIN_CONSOLE_ORIGIN: 'http://localhost:5173' }),
    ).toEqual([]);
  });

  test('each missing setting is named with the factor it turns off', () => {
    const noKey = enrolmentNotes({ ADMIN_CONSOLE_ORIGIN: 'http://localhost:5173' });
    expect(noKey).toHaveLength(1);
    expect(noKey[0]).toContain('FIELD_ENCRYPTION_KEY');
    expect(noKey[0]).toContain('authenticator app');
    const noOrigin = enrolmentNotes({ FIELD_ENCRYPTION_KEY: 'k' });
    expect(noOrigin).toHaveLength(1);
    expect(noOrigin[0]).toContain('ADMIN_CONSOLE_ORIGIN');
    expect(noOrigin[0]).toContain('passkeys are off');
  });

  test('with neither, it says the admin cannot finish enrolling', () => {
    const notes = enrolmentNotes({ FIELD_ENCRYPTION_KEY: '', ADMIN_CONSOLE_ORIGIN: '' });
    expect(notes).toHaveLength(3);
    expect(notes[2]).toContain('cannot finish enrolling');
  });
});

describe('dev-admin-invite refusals (MOD-01-API-dev-invite)', () => {
  test('only reserved test addresses', () => {
    for (const ok of ['dev@console.test', 'a@example.com', 'a@team.example.org'])
      expect(isTestAddress(ok)).toBe(true);
    for (const no of [
      'someone@gmail.com',
      'a@notexample.com',
      'a@example.com.evil.io',
      'a@test',
      'no-at-sign.test',
      '',
    ])
      expect(isTestAddress(no)).toBe(false);
  });

  test('a real address or no address: refused with exit 2, nothing written', async () => {
    for (const argv of [['--email', 'someone@gmail.com'], [], ['--unknown', 'x']]) {
      const { io, out, err } = capture();
      expect(await runDevAdminInvite(argv, { APP_ENV: 'local' }, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('usage: admin:dev-invite');
    }
  });

  test('outside APP_ENV=local: refused with exit 1 before any connection', async () => {
    for (const appEnv of ['staging', 'production', 'dev', undefined]) {
      const { io, out, err } = capture();
      const source = {
        ...process.env,
        APP_ENV: appEnv,
        ADMIN_DATABASE_URL: 'postgres://x@db.invalid:5432/x',
      };
      expect(await runDevAdminInvite(['--email', 'dev@console.test'], source, io)).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('this tool runs only with APP_ENV=local');
    }
  });

  test('a database that is not on this machine: refused with exit 1', async () => {
    expect(nonLocalDatabase('postgres://u:p@localhost:5432/db')).toBeNull();
    expect(nonLocalDatabase('postgres://u:p@127.0.0.1:5432/db')).toBeNull();
    const { io, out, err } = capture();
    const source = {
      APP_ENV: 'local',
      DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      ADMIN_DATABASE_URL: 'postgres://u:p@db.example.com:5432/db',
      REDIS_URL: 'redis://localhost:6379',
    };
    expect(await runDevAdminInvite(['--email', 'dev@console.test'], source, io)).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('only localhost or 127.0.0.1');
  });

  test('an environment the API would refuse: exit 1 with the parser message', async () => {
    const { io, err } = capture();
    expect(await runDevAdminInvite(['--email', 'dev@console.test'], { APP_ENV: 'local' }, io)).toBe(
      1,
    );
    expect(err.join('\n')).toContain('Invalid environment');
  });
});

describe.skipIf(!url)('dev-admin-invite on PostgreSQL (MOD-01-API-dev-invite)', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const created = new Set<string>();
  let ip = 0;
  const nextIp = () => `192.0.2.${200 + (++ip % 50)}`;

  const mint = async (email: string, argv: string[] = []) => {
    const { io, out, err } = capture();
    const code = await runDevAdminInvite(['--email', email, ...argv], process.env, io);
    const link = /^Invite link: (\S+)$/.exec(out[0] ?? '')?.[1];
    return { code, out, err, link, token: link?.split('/invite/')[1] };
  };

  const adminOf = async (email: string) => {
    const [row] = await database.db
      .select({ id: adminUsers.id, status: adminUsers.status })
      .from(adminUsers)
      .where(eq(adminUsers.email, email));
    if (row) created.add(row.id);
    return row;
  };

  const accept = (token: string) =>
    app.request(`/admin/v1/invites/${token}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: '{}',
    });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
    const access = createAdminAccess({
      appEnv: 'local',
      database,
      signIn: {
        state: createMemorySignInState(),
        cipher: createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32)))),
        passkeys: createPasskeyVerifier('http://localhost:5173'),
        breach: { isBreached: () => Promise.resolve(false) },
      },
    });
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'admin.login',
          scope: 'account_ip',
          maxRequests: 10,
          windowSeconds: 900,
          lockoutSeconds: 1800,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        rateLimits: { policies, limiter: createMemoryRateLimiter() },
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, signIn: access.signIn! },
      },
    });
  });

  afterAll(async () => {
    // An admin that accepted keeps its `admin.invite.accept` row, which cannot be deleted and
    // holds the admin; those stay, as in sign-in.test.ts (their e-mails are unique to the run).
    const ids = [...created];
    if (ids.length > 0) {
      await withAdminTx(database, async (tx) => {
        await tx.delete(adminSessions).where(inArray(adminSessions.adminId, ids));
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, ids));
      });
      const held = (
        await database.db
          .selectDistinct({ id: adminAuditLog.adminId })
          .from(adminAuditLog)
          .where(inArray(adminAuditLog.adminId, ids))
      ).map((r) => r.id);
      const free = ids.filter((id) => !held.includes(id));
      if (free.length > 0)
        await withAdminTx(database, (tx) =>
          tx.delete(adminUsers).where(inArray(adminUsers.id, free)),
        );
    }
    await database.close();
  });

  test('prints only the link and the expiry; the real accept route takes the token once', async () => {
    const email = `dev-accept.${run}@console.test`;
    const minted = await mint(email);
    expect(minted.code).toBe(0);
    // Standard output is only the link and the expiry; standard error carries only the
    // enrolment notes this machine's settings call for (P-0101), never the token.
    expect(minted.err).toEqual(
      enrolmentNotes({
        FIELD_ENCRYPTION_KEY: process.env.FIELD_ENCRYPTION_KEY,
        ADMIN_CONSOLE_ORIGIN: process.env.ADMIN_CONSOLE_ORIGIN,
      }),
    );
    expect(minted.err.join('\n')).not.toContain(minted.token ?? '-');
    expect(minted.out).toHaveLength(2);
    expect(minted.link).toMatch(/^https?:\/\/[^/]+\/invite\/[A-Za-z0-9_-]{43}$/);
    const expires = /^Expires: +(\S+)$/.exec(minted.out[1] ?? '')?.[1];
    // admin.invite_valid_hours is 72 in the seed.
    const hours = (new Date(expires ?? '').getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(71.9);
    expect(hours).toBeLessThanOrEqual(72);

    const admin = await adminOf(email);
    expect(admin?.status).toBe('invited');
    const roles = await database.db
      .select({ roleId: adminUserRoles.roleId })
      .from(adminUserRoles)
      .where(eq(adminUserRoles.adminId, admin!.id));
    expect(roles).toHaveLength(1);
    const audit = await database.db
      .select({ action: adminAuditLog.action, actorKind: adminAuditLog.actorKind })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.targetId, admin!.id));
    expect(audit).toEqual([{ action: 'admin.invite', actorKind: 'system' }]);

    const accepted = await accept(minted.token!);
    expect(accepted.status).toBe(204);
    expect(accepted.headers.getSetCookie().join(';')).toContain('mm_admin=');
    expect((await accept(minted.token!)).status).toBe(410);
  });

  test('a second run re-issues a still-invited admin; the first token stops working', async () => {
    const email = `dev-again.${run}@example.org`;
    const first = await mint(email);
    const second = await mint(email);
    expect([first.code, second.code]).toEqual([0, 0]);
    expect(second.token).not.toBe(first.token);
    const admin = await adminOf(email);
    const grants = await database.db
      .select({ id: adminUserRoles.id })
      .from(adminUserRoles)
      .where(eq(adminUserRoles.adminId, admin!.id));
    expect(grants).toHaveLength(1);
    const actions = (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, admin!.id))
    ).map((r) => r.action);
    expect(actions.sort()).toEqual(['admin.invite', 'admin.invite.resend']);
    expect((await accept(first.token!)).status).toBe(410);
  });

  test('an admin that is no longer invited: refused, exit 1', async () => {
    const email = `dev-active.${run}@console.test`;
    expect((await mint(email)).code).toBe(0);
    const admin = await adminOf(email);
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUsers)
        .set({ status: 'active', passwordHash: 'synthetic-not-a-real-hash' })
        .where(eq(adminUsers.id, admin!.id)),
    );
    const again = await mint(email);
    expect(again.code).toBe(1);
    expect(again.out).toEqual([]);
    expect(again.err.join('\n')).toContain('already exists and is active');
  });

  test('an unknown role: refused, exit 1, nothing written', async () => {
    const email = `dev-role.${run}@console.test`;
    const minted = await mint(email, ['--role', `no_such_role_${run}`]);
    expect(minted.code).toBe(1);
    expect(minted.err.join('\n')).toContain('no role with the key');
    expect(await adminOf(email)).toBeUndefined();
  });
});

test('accepts only the app_env() a local database reports', () => {
  expect(reportedEnvRefusal('development')).toBeNull();
  expect(reportedEnvRefusal('local')).toBeNull();
  for (const reported of ['staging', 'production', 'preview', 'Development', '']) {
    expect(reportedEnvRefusal(reported)).toContain('refused');
  }
});
