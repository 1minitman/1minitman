import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import {
  activateIfReady,
  bootstrapAdmins,
  BootstrapRefused,
  inviteTokenDigest,
  writeAudit,
  type BootstrapInput,
  type BootstrapInvite,
} from '../modules/admin-access';
import { createFieldCipher, localMasterKeySource } from '../platform/crypto';
import { parseCommand, printInvites, runBootstrapAdmins, USAGE } from './bootstrap-admins';

const url = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);
const at = (who: string) => `${who}.${run}@1minit.com`;
const person = (who: string, name = 'Synthetic First Admin') => `${at(who)}|${name}|${who}`;

const good = [
  '--env',
  'local',
  '--super-admin',
  person('first-a'),
  '--super-admin',
  person('first-b'),
  '--break-glass',
  person('glass'),
  '--reason',
  'Synthetic first admins for the bootstrap test',
];

const ioOf = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) }, out, err };
};

describe('the bootstrap CLI arguments', () => {
  test('a full command parses, addresses lower-cased', () => {
    const upper = good.map((v) => (v === person('first-a') ? person('first-a').toUpperCase() : v));
    const command = parseCommand(upper);
    expect(command).toMatchObject({
      env: 'local',
      superAdmins: [{ email: at('first-a').toLowerCase() }, { email: at('first-b') }],
      breakGlass: { email: at('glass'), fullName: 'Synthetic First Admin', displayName: 'glass' },
    });
  });

  test('each missing or wrong part is named', () => {
    const without = (flag: string) => {
      const i = good.indexOf(flag);
      return [...good.slice(0, i), ...good.slice(i + 2)];
    };
    expect(parseCommand(without('--env'))).toBe('give --env');
    expect(parseCommand(without('--super-admin'))).toBe('give two --super-admin');
    expect(parseCommand(without('--reason'))).toContain('give --reason');
    expect(parseCommand([...good, '--nope'])).toContain('--nope');
    const swap = (from: string, to: string) => good.map((v) => (v === from ? to : v));
    expect(parseCommand(swap(person('glass'), 'only-an-address'))).toContain("'<email>|");
    expect(parseCommand(swap(person('glass'), `not mail|Some Name|Some`))).toContain(
      'not an e-mail address',
    );
    expect(parseCommand(swap(person('glass'), `${at('glass')}|X|glass`))).toContain('full name');
    expect(parseCommand(swap(person('glass'), `${at('glass')}|Some Name|X`))).toContain(
      'display name',
    );
    expect(parseCommand(swap(person('glass'), person('first-a')))).toBe(
      'the three addresses must differ',
    );
  });

  test('the usage says who runs it and that the links are secrets', async () => {
    expect(USAGE).toContain('the owner runs this, never an agent');
    expect(USAGE).toContain('never paste them into chat, tickets or logs');
    const { io, err } = ioOf();
    expect(await runBootstrapAdmins(['--env'], {}, io)).toBe(2);
    expect(err.join('\n')).toContain(USAGE);
  });

  test('the links are printed once each, with the secret warning first', () => {
    const { io, out } = ioOf();
    const expiresAt = new Date('2026-12-10T10:00:00.000Z');
    printInvites(io, [
      {
        adminId: 'a',
        email: at('a'),
        breakGlass: false,
        url: 'https://c.test/invite/A',
        expiresAt,
      },
      { adminId: 'g', email: at('g'), breakGlass: true, url: 'https://c.test/invite/G', expiresAt },
    ]);
    expect(out[0]).toContain('never paste them into chat, tickets or logs');
    expect(out.filter((l) => l.includes('/invite/A'))).toHaveLength(1);
    expect(out.join('\n')).toContain('break-glass (custodians only, no e-mail sent)');
    expect(out.join('\n')).toContain('super_admin (N37 queued)');
  });

  test('missing settings refuse before the database is touched', async () => {
    const key = Buffer.from(randomBytes(32)).toString('base64');
    const cases: [Record<string, string>, string][] = [
      [{}, 'ADMIN_DATABASE_URL is not set'],
      [{ ADMIN_DATABASE_URL: 'postgres://x@localhost/x' }, 'ADMIN_CONSOLE_ORIGIN'],
      [
        { ADMIN_DATABASE_URL: 'postgres://x@localhost/x', ADMIN_CONSOLE_ORIGIN: 'http://a.test' },
        'no field key',
      ],
    ];
    for (const [source, message] of cases) {
      const { io, err } = ioOf();
      expect(await runBootstrapAdmins(good, source, io)).toBe(1);
      expect(err.join('\n')).toContain(message);
    }
    // Outside local the console origin must be https.
    const { io, err } = ioOf();
    const staging = good.map((v) => (v === 'local' ? 'staging' : v));
    const source = {
      ADMIN_DATABASE_URL: 'postgres://x@localhost/x',
      ADMIN_CONSOLE_ORIGIN: 'http://console.test',
      FIELD_ENCRYPTION_KEY: key,
    };
    expect(await runBootstrapAdmins(staging, source, io)).toBe(1);
    expect(err.join('\n')).toContain('https outside local');
  });
});

describe.skipIf(!url)('the first admins on PostgreSQL (MOD-01-API-09 (d), TRX-134)', () => {
  let database: Database;
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const ORIGIN = 'http://localhost:5173';

  /** Runs `body` in a transaction that is always rolled back. */
  class RolledBack extends Error {}
  const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
    let result: T | undefined;
    try {
      await withAdminTx(database, async (tx) => {
        result = await body(tx);
        throw new RolledBack();
      });
    } catch (error) {
      if (!(error instanceof RolledBack)) throw error;
    }
    return result as T;
  };

  /** A database as new: no active admin, no break-glass account (inside the rolled-back tx). */
  const asNew = async (tx: Tx) => {
    await tx.execute(sql`UPDATE admin_users SET status = 'suspended' WHERE status = 'active'`);
    await tx.execute(sql`UPDATE admin_users SET is_break_glass = false WHERE is_break_glass`);
  };

  const input = (who = 'tx'): BootstrapInput => ({
    superAdmins: [
      { email: at(`${who}-a`), fullName: 'Synthetic First Admin', displayName: 'First A' },
      { email: at(`${who}-b`), fullName: 'Synthetic First Admin', displayName: 'First B' },
    ],
    breakGlass: { email: at(`${who}-glass`), fullName: 'Synthetic Glass', displayName: 'Glass' },
    consoleOrigin: ORIGIN,
  });

  const bootstrap = (tx: Tx, value: BootstrapInput) =>
    bootstrapAdmins(
      tx,
      (entry) => writeAudit(tx, { actorKind: 'system', reason: 'Synthetic bootstrap' }, entry),
      cipher,
      value,
    );

  const refusalOf = async (tx: Tx, value: BootstrapInput) => {
    try {
      await bootstrap(tx, value);
      return null;
    } catch (error) {
      if (error instanceof BootstrapRefused) return error.refusal;
      throw error;
    }
  };

  beforeAll(() => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    await database.close();
  });

  test('two super_admin invites with N37, the break-glass invite without, all audited', async () => {
    const seen = await rolledBack(async (tx) => {
      await asNew(tx);
      const invites = await bootstrap(tx, input());
      const ids = invites.map((i) => i.adminId);
      const users = await tx.execute<{
        id: string;
        status: string;
        is_break_glass: boolean;
        invite_token_hash: Uint8Array | null;
      }>(sql`
        SELECT id::text AS id, status::text AS status, is_break_glass, invite_token_hash
        FROM admin_users WHERE id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`);
      const grants = await tx.execute<{ admin_id: string; key: string; scope_kind: string }>(sql`
        SELECT g.admin_id::text AS admin_id, r.key, g.scope_kind::text AS scope_kind
        FROM admin_user_roles g JOIN admin_roles r ON r.id = g.role_id
        WHERE g.revoked_at IS NULL AND g.admin_id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`);
      const mail = await tx.execute<{
        ref: string;
        template_code: string;
        name: string | null;
      }>(sql`
        SELECT recipient_ref_id::text AS ref, template_code, params->>'name' AS name
        FROM notifications
        WHERE template_code = 'N37' AND recipient_ref_id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`);
      const audit = await tx.execute<{ actor_kind: string; after: Record<string, unknown> }>(sql`
        SELECT actor_kind::text AS actor_kind, after FROM admin_audit_log
        WHERE action = 'admin.invite' AND target_id IN (${sql.join(ids, sql`, `)})`);
      const again = await refusalOf(tx, input('again'));
      const [team] = await tx.execute<{ value: string }>(sql`
        SELECT value FROM i18n_strings
        WHERE key = 'n37.inviter.team' AND locale = 'en' AND status = 'published'`);
      return { invites, users, grants, mail, audit, again, team };
    });
    const [a, b, glass] = seen.invites as [BootstrapInvite, BootstrapInvite, BootstrapInvite];
    expect([a.breakGlass, b.breakGlass, glass.breakGlass]).toEqual([false, false, true]);
    for (const invite of seen.invites) {
      expect(invite.url.startsWith(`${ORIGIN}/invite/`)).toBe(true);
      const token = invite.url.slice(`${ORIGIN}/invite/`.length);
      const row = seen.users.find((u) => u.id === invite.adminId)!;
      expect(row.status).toBe('invited');
      expect(row.is_break_glass).toBe(invite.breakGlass);
      expect(Buffer.from(row.invite_token_hash!)).toEqual(Buffer.from(inviteTokenDigest(token)));
    }
    expect(seen.grants.map((g) => [g.admin_id, g.key, g.scope_kind]).sort()).toEqual(
      [
        [a.adminId, 'super_admin', 'global'],
        [b.adminId, 'super_admin', 'global'],
      ].sort(),
    );
    expect(seen.mail.map((m) => m.ref).sort()).toEqual([a.adminId, b.adminId].sort());
    // No admin invites the first admins: N37's `name` is the published copy (P-0307, 0038).
    const team = seen.team?.value ?? '';
    expect(team).not.toBe('');
    expect(seen.mail.map((m) => m.name)).toEqual([team, team]);
    expect(seen.audit).toHaveLength(3);
    for (const row of seen.audit) {
      expect(row.actor_kind).toBe('system');
      expect(row.after).toMatchObject({ bootstrap: true, status: 'invited' });
    }
    // Once is enough: the break-glass account now exists.
    expect(seen.again).toBe('break_glass_exists');
  });

  test('an accepted break-glass invite seals the account: suspended, no grant, sessions ended', async () => {
    const seen = await rolledBack(async (tx) => {
      await asNew(tx);
      const invites = await bootstrap(tx, input('seal'));
      const glass = invites.find((i) => i.breakGlass)!.adminId;
      const first = invites.find((i) => !i.breakGlass)!.adminId;
      // As acceptance and enrolment leave them: a password, and a factor.
      for (const id of [glass, first]) {
        await tx.execute(sql`
          UPDATE admin_users SET password_hash = 'synthetic-not-a-real-hash', password_set_at = now()
          WHERE id = ${id}::uuid`);
      }
      // An authenticator app is not the break-glass account's factor (TRX-123 (8)).
      await tx.execute(sql`
        INSERT INTO admin_mfa_factors (admin_id, kind, label, totp_secret_enc, confirmed_at)
        VALUES (${glass}::uuid, 'totp', 'not its key', '\\x01', now()),
               (${first}::uuid, 'totp', 'app', '\\x01', now())`);
      const withApp = await activateIfReady(tx, glass);
      await tx.execute(sql`
        INSERT INTO admin_mfa_factors
          (admin_id, kind, label, webauthn_credential_id, webauthn_public_key, confirmed_at)
        VALUES (${glass}::uuid, 'webauthn', 'hardware key', ${randomBytes(16)}, '\\x01', now())`);
      await tx.execute(sql`
        INSERT INTO admin_sessions
          (admin_id, token_hash, mfa_verified_at, idle_expires_at, expires_at)
        VALUES (${glass}::uuid, ${randomBytes(32)}, now(), now() + interval '30 minutes',
                now() + interval '8 hours')`);
      const withKey = await activateIfReady(tx, glass);
      const ordinary = await activateIfReady(tx, first);
      const [row] = await tx.execute<{ status: string; grants: number; live: number }>(sql`
        SELECT u.status::text AS status,
               (SELECT count(*)::int FROM admin_user_roles g
                 WHERE g.admin_id = u.id AND g.revoked_at IS NULL) AS grants,
               (SELECT count(*)::int FROM admin_sessions s
                 WHERE s.admin_id = u.id AND s.revoked_at IS NULL) AS live
        FROM admin_users u WHERE u.id = ${glass}::uuid`);
      return { withApp, withKey, ordinary, row };
    });
    expect(seen.withApp).toBeNull();
    expect(seen.withKey).toBe('suspended');
    expect(seen.row).toEqual({ status: 'suspended', grants: 0, live: 0 });
    expect(seen.ordinary).toBe('active');
  });

  test('it refuses an active super admin, an address in use and one off the staff domains', async () => {
    const seen = await rolledBack(async (tx) => {
      await asNew(tx);
      const [taken] = await tx.execute<{ id: string }>(sql`
        INSERT INTO admin_users (email, full_name, display_name, status)
        VALUES (${at('taken')}, 'Synthetic Taken', 'Taken', 'invited') RETURNING id::text AS id`);
      const value = input('refuse');
      const inUse = await refusalOf(tx, {
        ...value,
        superAdmins: [{ ...value.superAdmins[0], email: at('taken') }, value.superAdmins[1]],
      });
      const offDomain = await refusalOf(tx, {
        ...value,
        breakGlass: { ...value.breakGlass, email: `glass.${run}@example.org` },
      });
      // An active admin with a live global super_admin grant.
      await tx.execute(sql`
        UPDATE admin_users SET status = 'active', password_hash = 'synthetic-not-a-real-hash'
        WHERE id = ${taken!.id}::uuid`);
      await tx.execute(sql`
        INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
        SELECT ${taken!.id}::uuid, id, 'global' FROM admin_roles WHERE key = 'super_admin'`);
      const active = await refusalOf(tx, value);
      return { inUse, offDomain, active };
    });
    expect(seen).toEqual({
      inUse: 'address_in_use',
      offDomain: 'not_staff_domain',
      active: 'super_admin_exists',
    });
  });

  test('it refuses when the inviter copy is not published, before making anyone', async () => {
    const seen = await rolledBack(async (tx) => {
      await asNew(tx);
      await tx.execute(sql`
        UPDATE i18n_strings SET status = 'draft' WHERE key = 'n37.inviter.team' AND locale = 'en'`);
      const refused = await refusalOf(tx, input('nocopy'));
      const [made] = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM admin_users WHERE email LIKE ${`%nocopy%`}`);
      return { refused, made: made?.n };
    });
    expect(seen).toEqual({ refused: 'no_inviter_copy', made: 0 });
  });

  test('the CLI checks --env against what the database reports', async () => {
    const source = {
      ADMIN_DATABASE_URL: url,
      ADMIN_CONSOLE_ORIGIN: 'https://console.test',
      FIELD_ENCRYPTION_KEY: Buffer.from(randomBytes(32)).toString('base64'),
    };
    const wrong = ioOf();
    const elsewhere = good.map((v) => (v === 'local' ? 'demo' : v));
    expect(await runBootstrapAdmins(elsewhere, source, wrong.io)).toBe(1);
    expect(wrong.err.join('\n')).toMatch(/refused: .*demo/);
    expect(wrong.out).toHaveLength(0);
  });
});
