import { assertAppEnv, createDatabase, type Database } from '@1minitman/db';
import { adminRoles, adminUserRoles, adminUsers, remoteConfig } from '@1minitman/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { parseArgs } from 'node:util';
import { loadEnv } from '../config/env';
import { newInviteToken, withAuditedAdminTx } from '../modules/admin-access';

// A developer tool, local only (MOD-01-API-dev-invite): mints an admin invite link so the console
// can be signed in to before invites can be created through the API (MOD-01-API-08).
//
//   pnpm --filter @1minitman/api admin:dev-invite --email dev@console.test [--role super_admin]
//
// It writes what an invite is to the accept route (rule 16): an `invited` admin with the SHA-256
// of a new token and an expiry of `admin.invite_valid_hours`, a global grant of the role, and the
// `admin.invite` audit row, as actor `system`. `admin_users.email` is unique, so a second run for
// the same address re-issues the invite of a still-`invited` admin (a new token, the old one
// stops working: `admin.invite.resend`) and refuses any other status.
//
// It prints the link and its expiry, nothing else.

/** The seeded role of a full admin, the one the module's tests grant (`pipeline.test.ts`). */
export const DEFAULT_ROLE = 'super_admin';

/** Hosts the tool writes to; anything else could be a shared database. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * What a local database login reports from `app_env()`: `development` is the function's default
 * when no `app.env` is set, and `local` when a developer sets it. A hosted login carries its own
 * `app.env` (TRX-056). Anything else is refused, not only `staging` and `production`. A hosted
 * login reached through a tunnel with no `app.env` set would report `development`; the host check
 * above (localhost or 127.0.0.1 only) is the guard that catches that case.
 */
const LOCAL_REPORTED_ENVS = new Set(['development', 'local']);

/** The refusal message for what the database reported, or null when it is a local database. */
export const reportedEnvRefusal = (reported: string): string | null =>
  LOCAL_REPORTED_ENVS.has(reported)
    ? null
    : `refused: the database reports app_env() = ${reported || 'nothing'}; only development or local`;

/**
 * The console's local origin, from `apps/admin/vite.config.ts` (port 5173), when
 * `ADMIN_CONSOLE_ORIGIN` is empty.
 */
const LOCAL_CONSOLE_ORIGIN = 'http://localhost:5173';

/**
 * The console's invite path, as the N37 staff invitation links it (migration 0009). The console
 * route does not exist yet (`MOD-01-ADM-01`); until it does, accept the token with
 * `POST /admin/v1/invites/{token}/accept`.
 */
const invitePath = (token: string) => `/invite/${token}`;

/** Written as the reason of the audit rows, so a dev invite is never mistaken for a real one. */
const AUDIT_REASON = 'Local developer invite (dev-admin-invite, MOD-01-API-dev-invite)';

const USAGE =
  'usage: admin:dev-invite --email <address ending .test, example.com or example.org> [--role <role key>]';

/** Reserved names only (RFC 2606): `*.test`, `example.com`, `example.org` and their subdomains. */
export const isTestAddress = (email: string) => {
  const match = /^[^@\s]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(email);
  const domain = match?.[1]?.toLowerCase();
  if (!domain) return false;
  return (
    domain.endsWith('.test') ||
    ['example.com', 'example.org'].some((d) => domain === d || domain.endsWith(`.${d}`))
  );
};

/** Why the tool will not touch this database, or null when the URL names this machine. */
export const nonLocalDatabase = (url: string) => {
  const host = new URL(url).hostname;
  return LOCAL_HOSTS.has(host)
    ? null
    : `ADMIN_DATABASE_URL points at ${host}; only localhost or 127.0.0.1`;
};

export interface DevInvite {
  url: string;
  expiresAt: Date;
  adminId: string;
  reissued: boolean;
}

class Refusal extends Error {}

/** Writes the invite; refuses an unknown role, a missing config key or a non-invited admin. */
export const mintDevInvite = async (
  database: Database,
  input: { email: string; roleKey: string; consoleOrigin: string; now: Date },
): Promise<DevInvite> => {
  const { db } = database;
  const [config] = await db
    .select({ value: remoteConfig.value })
    .from(remoteConfig)
    .where(eq(remoteConfig.key, 'admin.invite_valid_hours'))
    .limit(1);
  const hours = Number(config?.value);
  if (!Number.isInteger(hours) || hours <= 0)
    throw new Refusal('remote_config admin.invite_valid_hours is missing; run pnpm db:migrate');

  const [role] = await db
    .select({ id: adminRoles.id })
    .from(adminRoles)
    .where(and(eq(adminRoles.key, input.roleKey), isNull(adminRoles.archivedAt)))
    .limit(1);
  if (!role) throw new Refusal(`no role with the key ${input.roleKey}`);

  const [existing] = await db
    .select({ id: adminUsers.id, status: adminUsers.status })
    .from(adminUsers)
    .where(eq(adminUsers.email, input.email))
    .limit(1);
  if (existing && existing.status !== 'invited')
    throw new Refusal(
      `an admin with this e-mail already exists and is ${existing.status}; sign in instead`,
    );

  const { token, tokenHash } = newInviteToken();
  const expiresAt = new Date(input.now.getTime() + hours * 3_600_000);
  const adminId = await withAuditedAdminTx(
    database,
    { actorKind: 'system', reason: AUDIT_REASON },
    async (tx, audit) => {
      let id: string;
      if (existing) {
        await tx
          .update(adminUsers)
          .set({ inviteTokenHash: tokenHash, inviteExpiresAt: expiresAt })
          .where(and(eq(adminUsers.id, existing.id), eq(adminUsers.status, 'invited')));
        id = existing.id;
        await audit({ action: 'admin.invite.resend', targetType: 'admin_user', targetId: id });
      } else {
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: input.email,
            fullName: 'Local Developer Admin',
            displayName: 'Local dev',
            status: 'invited',
            inviteTokenHash: tokenHash,
            inviteExpiresAt: expiresAt,
          })
          .returning({ id: adminUsers.id });
        id = user!.id;
        await audit({
          action: 'admin.invite',
          targetType: 'admin_user',
          targetId: id,
          after: { status: 'invited', role_key: input.roleKey },
          plain: ['status', 'role_key'],
        });
      }
      const [held] = await tx
        .select({ id: adminUserRoles.id })
        .from(adminUserRoles)
        .where(
          and(
            eq(adminUserRoles.adminId, id),
            eq(adminUserRoles.roleId, role.id),
            isNull(adminUserRoles.revokedAt),
          ),
        )
        .limit(1);
      if (!held) await tx.insert(adminUserRoles).values({ adminId: id, roleId: role.id });
      return id;
    },
  );
  return {
    url: `${input.consoleOrigin}${invitePath(token)}`,
    expiresAt,
    adminId,
    reissued: Boolean(existing),
  };
};

/**
 * What the invited admin will need to finish enrolling, if this machine's settings leave it out
 * (P-0101): an authenticator app needs the field key, a passkey needs the console origin. With
 * neither, the invite can be accepted but no second factor can be enrolled.
 */
export const enrolmentNotes = (env: {
  FIELD_ENCRYPTION_KEY?: string;
  ADMIN_CONSOLE_ORIGIN?: string;
}): string[] => {
  const notes: string[] = [];
  if (!env.FIELD_ENCRYPTION_KEY)
    notes.push(
      'note: FIELD_ENCRYPTION_KEY is not set, so an authenticator app cannot be enrolled; set it in .env.development to `openssl rand -base64 32` (docs/USAGE.md).',
    );
  if (!env.ADMIN_CONSOLE_ORIGIN)
    notes.push(
      `note: ADMIN_CONSOLE_ORIGIN is not set, so passkeys are off; set it in .env.development to ${LOCAL_CONSOLE_ORIGIN} (docs/USAGE.md).`,
    );
  if (notes.length === 2)
    notes.push('note: with neither set, this admin cannot finish enrolling a second factor.');
  return notes;
};

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const consoleIo: Io = { out: console.log, err: console.error };

/** The whole command; returns the exit code (0 done, 1 refused, 2 wrong arguments). */
export const runDevAdminInvite = async (
  argv: string[],
  source: Record<string, string | undefined> = process.env,
  io: Io = consoleIo,
  now: () => Date = () => new Date(),
): Promise<number> => {
  let values: { email?: string; role?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { email: { type: 'string' }, role: { type: 'string', default: DEFAULT_ROLE } },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const email = values.email?.trim() ?? '';
  if (!isTestAddress(email)) {
    io.err(`refused: ${email || 'no --email'} is not a reserved test address\n${USAGE}`);
    return 2;
  }

  const appEnv = source.APP_ENV?.trim();
  if (appEnv !== 'local') {
    io.err(`refused: APP_ENV is ${appEnv || 'unset'}; this tool runs only with APP_ENV=local`);
    return 1;
  }
  let env: ReturnType<typeof loadEnv>;
  try {
    env = loadEnv(source);
  } catch (error) {
    io.err((error as Error).message);
    return 1;
  }
  const remote = nonLocalDatabase(env.ADMIN_DATABASE_URL);
  if (remote) {
    io.err(`refused: ${remote}`);
    return 1;
  }

  const database = createDatabase({
    url: env.ADMIN_DATABASE_URL,
    surface: 'admin',
    appEnv: env.APP_ENV,
    max: 1,
    applicationName: 'dev-admin-invite',
  });
  try {
    const refusal = reportedEnvRefusal(await assertAppEnv(database));
    if (refusal) {
      io.err(refusal);
      return 1;
    }
    const invite = await mintDevInvite(database, {
      email,
      roleKey: values.role ?? DEFAULT_ROLE,
      consoleOrigin: env.ADMIN_CONSOLE_ORIGIN || LOCAL_CONSOLE_ORIGIN,
      now: now(),
    });
    io.out(`Invite link: ${invite.url}`);
    io.out(`Expires:     ${invite.expiresAt.toISOString()}`);
    for (const note of enrolmentNotes(env)) io.err(note);
    return 0;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    io.err(`refused: ${error.message}`);
    return 1;
  } finally {
    await database.close();
  }
};

if (import.meta.main) process.exit(await runDevAdminInvite(Bun.argv.slice(2)));
