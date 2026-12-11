import { assertAppEnv, createDatabase, type Database } from '@1minitman/db';
import { parseArgs } from 'node:util';
import {
  BootstrapRefused,
  bootstrapAdmins,
  DISPLAY_NAME,
  FULL_NAME,
  normaliseEmail,
  withAuditedAdminTx,
  type BootstrapInput,
  type BootstrapInvite,
  type BootstrapPerson,
  type BootstrapRefusal,
} from '../modules/admin-access';
import { ProblemError } from '../platform/errors';
import { createFieldCipher, fieldKeySourceFromEnv, type FieldCipher } from '../platform/crypto';

// The first admins (MOD-01-API-09 (d), GAP-MOD01-06, TRX-025 as refined by TRX-134): run once
// on a new environment, before anyone can sign in to the console.
//
//   bun src/cli/bootstrap-admins.ts --env <name> \
//     --super-admin '<email>|<full name>|<display name>' \
//     --super-admin '<email>|<full name>|<display name>' \
//     --break-glass '<email>|<full name>|<display name>' --reason <text>
//
// On hosted environments the owner runs it, never an agent. It creates two `super_admin` invites
// (N37 queued for each) and the break-glass account as an invite for its custodians only; it
// prints every link once. It refuses once an active super admin exists, when a break-glass
// account exists, or when an address is in use or off the staff domains. It reads
// ADMIN_DATABASE_URL, ADMIN_CONSOLE_ORIGIN and the field key (FIELD_ENCRYPTION_KEY, or the AWS
// KMS settings); `--env` must equal what the database reports from `app_env()`.

export const USAGE = [
  "usage: bootstrap-admins --env <app_env> --super-admin '<email>|<full name>|<display name>' " +
    "--super-admin '<email>|<full name>|<display name>' --break-glass '<email>|<full name>|<display name>' " +
    '--reason <text>',
  'On hosted environments the owner runs this, never an agent.',
  'It prints each invite link once. The links are secrets: give each only to its person (the',
  'break-glass link to its custodians), and never paste them into chat, tickets or logs.',
  'Reads ADMIN_DATABASE_URL, ADMIN_CONSOLE_ORIGIN and the field key; --env must equal what the',
  'database reports from app_env().',
].join('\n');

/** `admin_audit_log.reason`, as every admin reason (rule 5). */
const REASON = { min: 5, max: 2000 } as const;

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const consoleIo: Io = { out: console.log, err: console.error };

export interface BootstrapCommand {
  env: string;
  superAdmins: [BootstrapPerson, BootstrapPerson];
  breakGlass: BootstrapPerson;
  reason: string;
}

const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    options: {
      env: { type: 'string' },
      'super-admin': { type: 'string', multiple: true },
      'break-glass': { type: 'string' },
      reason: { type: 'string' },
    },
    strict: true,
  });

const within = (text: string, bounds: { min: number; max: number }) =>
  text.length >= bounds.min && text.length <= bounds.max;

/** `<email>|<full name>|<display name>`, or why it is wrong. */
const person = (flag: string, value: string): BootstrapPerson | string => {
  const parts = value.split('|').map((part) => part.trim());
  if (parts.length !== 3) return `--${flag} is '<email>|<full name>|<display name>'`;
  const [address, fullName, displayName] = parts as [string, string, string];
  const email = normaliseEmail(address);
  if (!email) return `--${flag}: ${address || 'nothing'} is not an e-mail address`;
  if (!within(fullName, FULL_NAME))
    return `--${flag}: the full name is ${FULL_NAME.min} to ${FULL_NAME.max} characters`;
  if (!within(displayName, DISPLAY_NAME))
    return `--${flag}: the display name is ${DISPLAY_NAME.min} to ${DISPLAY_NAME.max} characters`;
  return { email, fullName, displayName };
};

/** The command, or why it is wrong. */
export const parseCommand = (argv: string[]): BootstrapCommand | string => {
  let values: ReturnType<typeof parse>['values'];
  try {
    ({ values } = parse(argv));
  } catch (error) {
    return (error as Error).message;
  }
  const env = values.env?.trim() ?? '';
  if (!env) return 'give --env';
  const supers = values['super-admin'] ?? [];
  if (supers.length !== 2) return 'give two --super-admin';
  const people: BootstrapPerson[] = [];
  for (const [flag, value] of [
    ['super-admin', supers[0]!],
    ['super-admin', supers[1]!],
    ['break-glass', values['break-glass'] ?? ''],
  ] as const) {
    const parsed = person(flag, value);
    if (typeof parsed === 'string') return parsed;
    people.push(parsed);
  }
  if (new Set(people.map((p) => p.email)).size !== 3) return 'the three addresses must differ';
  const reason = values.reason?.trim() ?? '';
  if (!within(reason, REASON)) return `give --reason of ${REASON.min} to ${REASON.max} characters`;
  return {
    env,
    superAdmins: [people[0]!, people[1]!],
    breakGlass: people[2]!,
    reason,
  };
};

const REFUSALS: Record<BootstrapRefusal, string> = {
  super_admin_exists: 'an active super admin exists; invite admins from the console',
  break_glass_exists: 'a break-glass account exists already',
  address_in_use: 'an admin has this address',
  not_staff_domain: 'the address is not on a staff domain (admin.allowed_email_domains)',
  no_staff_domains: 'admin.allowed_email_domains is missing or malformed',
  no_super_admin_role: 'the super_admin role is not seeded',
  no_inviter_copy: 'n37.inviter.team is not published in en (migration 0038)',
};

/** Creates the first admins in one audited system transaction. */
export const runCommand = (
  database: Database,
  cipher: FieldCipher,
  command: BootstrapCommand,
  consoleOrigin: string,
): Promise<BootstrapInvite[]> => {
  const input: BootstrapInput = {
    superAdmins: command.superAdmins,
    breakGlass: command.breakGlass,
    consoleOrigin,
  };
  return withAuditedAdminTx(
    database,
    { actorKind: 'system', reason: command.reason },
    (tx, audit) => bootstrapAdmins(tx, audit, cipher, input),
  );
};

/** Prints the links: to this terminal only, once; nothing writes them anywhere else (TRX-134). */
export const printInvites = (io: Io, invites: BootstrapInvite[]) => {
  io.out(
    'Invite links. Secrets: give each only to its person; never paste them into chat, tickets or logs.',
  );
  for (const invite of invites) {
    const who = invite.breakGlass
      ? 'break-glass (custodians only, no e-mail sent)'
      : 'super_admin (N37 queued)';
    io.out(`${invite.email}  ${who}  expires ${invite.expiresAt.toISOString()}`);
    io.out(`  ${invite.url}`);
  }
};

/** The whole command; returns the exit code (0 done, 1 refused, 2 wrong arguments). */
export const runBootstrapAdmins = async (
  argv: string[],
  source: Record<string, string | undefined> = process.env,
  io: Io = consoleIo,
): Promise<number> => {
  const command = parseCommand(argv);
  if (typeof command === 'string') {
    io.err(`${command}\n${USAGE}`);
    return 2;
  }
  const url = source.ADMIN_DATABASE_URL?.trim();
  if (!url) {
    io.err('refused: ADMIN_DATABASE_URL is not set');
    return 1;
  }
  const origin = source.ADMIN_CONSOLE_ORIGIN?.trim().replace(/\/+$/, '') ?? '';
  if (
    !/^https?:\/\/[^/\s]+$/.test(origin) ||
    (command.env !== 'local' && !origin.startsWith('https:'))
  ) {
    io.err('refused: ADMIN_CONSOLE_ORIGIN is not set to the console origin (https outside local)');
    return 1;
  }
  let cipher: FieldCipher;
  try {
    const keys = fieldKeySourceFromEnv({
      APP_ENV: command.env,
      FIELD_ENCRYPTION_KEY: source.FIELD_ENCRYPTION_KEY?.trim() ?? '',
      AWS_REGION: source.AWS_REGION?.trim() ?? '',
      AWS_ACCESS_KEY_ID: source.AWS_ACCESS_KEY_ID?.trim() ?? '',
      AWS_SECRET_ACCESS_KEY: source.AWS_SECRET_ACCESS_KEY?.trim() ?? '',
      AWS_KMS_KEY_ID: source.AWS_KMS_KEY_ID?.trim() ?? '',
    });
    if (!keys) throw new Error('no field key is configured');
    cipher = createFieldCipher(keys);
  } catch (error) {
    io.err(`refused: ${(error as Error).message} (the invite e-mails need it)`);
    return 1;
  }
  const database = createDatabase({
    url,
    surface: 'admin',
    appEnv: command.env,
    max: 1,
    applicationName: 'bootstrap-admins',
  });
  try {
    const reported = await assertAppEnv(database);
    if (reported !== command.env) {
      io.err(`refused: --env is ${command.env} but the database reports ${reported || 'nothing'}`);
      return 1;
    }
    const invites = await runCommand(database, cipher, command, origin);
    printInvites(io, invites);
    return 0;
  } catch (error) {
    if (error instanceof BootstrapRefused) {
      io.err(`refused: ${REFUSALS[error.refusal]}${error.detail ? ` (${error.detail})` : ''}`);
      return 1;
    }
    if (error instanceof ProblemError) {
      io.err(
        `refused: ${error.code} (a setting such as admin.invite_valid_hours is missing, or the field key failed)`,
      );
      return 1;
    }
    if (error instanceof Error && error.name === 'AppEnvMismatchError') {
      io.err(`refused: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    await database.close();
  }
};

if (import.meta.main) process.exit(await runBootstrapAdmins(Bun.argv.slice(2)));
