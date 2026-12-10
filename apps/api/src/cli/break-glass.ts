import {
  assertAppEnv,
  BreakGlassRefused,
  closeBreakGlass,
  createDatabase,
  openBreakGlass,
  type Database,
} from '@1minitman/db';
import { parseArgs } from 'node:util';
import { withAuditedAdminTx } from '../modules/admin-access';

// The offline break-glass procedure (MOD-01-API-09 (c), rule 24, [ADM A03g] step 2, TRX-123):
// for when no super admin can sign in to approve `POST /admin/v1/break-glass/activate`. Two
// custodians, together, open or close the break-glass account straight in the database.
//
//   bun src/cli/break-glass.ts activate --env <name> --custodian <name> --custodian <name> \
//     --reason <text>
//   bun src/cli/break-glass.ts close --env <name> --custodian <name> --custodian <name> \
//     --reason <text>
//
// On staging and production the owner runs it, never an agent. It reads ADMIN_DATABASE_URL and
// nothing else; `--env` must equal what that database reports from `app_env()`, so the command
// cannot be pointed at the wrong environment by mistake. Activation writes what an approved
// request does (the account active, a 4-hour `super_admin` grant, `breakglass.activated` to
// every super admin) and refuses while a grant is open; closing is `POST /break-glass/close`.
// The audit rows are `actor_kind = system` with the custodians' names in `after.custodians`.

export const USAGE = [
  'usage: break-glass <activate|close> --env <app_env> --custodian <name> --custodian <name> --reason <text>',
  'On staging and production the owner runs this, never an agent.',
  'Reads ADMIN_DATABASE_URL; --env must equal what that database reports from app_env().',
].join('\n');

/** `admin_audit_log.reason`, as every admin reason (rule 5). */
const REASON = { min: 5, max: 2000 } as const;
/** A custodian's name, as `admin_users.full_name`. */
const NAME = { min: 2, max: 120 } as const;

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const consoleIo: Io = { out: console.log, err: console.error };

export interface BreakGlassCommand {
  verb: 'activate' | 'close';
  env: string;
  custodians: [string, string];
  reason: string;
}

const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    options: {
      env: { type: 'string' },
      custodian: { type: 'string', multiple: true },
      reason: { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  });

/** The command, or why it is wrong. */
export const parseCommand = (argv: string[]): BreakGlassCommand | string => {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    return (error as Error).message;
  }
  const { values, positionals } = parsed;
  const [verb, ...rest] = positionals;
  if ((verb !== 'activate' && verb !== 'close') || rest.length > 0)
    return 'give one of: activate, close';
  const env = values.env?.trim() ?? '';
  if (!env) return 'give --env';
  const custodians = (values.custodian ?? []).map((name) => name.trim());
  if (custodians.length !== 2) return 'give two --custodian names';
  if (custodians.some((name) => name.length < NAME.min || name.length > NAME.max))
    return `a custodian's name is ${NAME.min} to ${NAME.max} characters`;
  if (custodians[0]!.toLowerCase() === custodians[1]!.toLowerCase())
    return 'the two custodians are two different people';
  const reason = values.reason?.trim() ?? '';
  if (reason.length < REASON.min || reason.length > REASON.max)
    return `give --reason of ${REASON.min} to ${REASON.max} characters`;
  return { verb, env, custodians: [custodians[0]!, custodians[1]!], reason };
};

const REFUSALS = {
  no_account: 'no break-glass account exists (bootstrap creates it)',
  not_suspended: 'the break-glass account is not suspended (not yet sealed, or already open)',
  live_grant: 'a break-glass grant is still open; close it first',
  not_open: 'no break-glass grant is open',
} as const;

/** Opens or closes the account in one audited system transaction. */
export const runCommand = async (database: Database, command: BreakGlassCommand) => {
  const context = { actorKind: 'system' as const, reason: command.reason };
  const custodians = [...command.custodians];
  if (command.verb === 'activate') {
    return withAuditedAdminTx(database, context, async (tx, audit) => {
      const opened = await openBreakGlass(tx, { grantedBy: null });
      await audit({
        action: 'breakglass.activate',
        targetType: 'admin_user',
        targetId: opened.adminId,
        before: opened.before,
        after: { ...opened.after, offline: true, custodians },
        // Staff names are shown to every admin who may read admins (TRX-120).
        plain: [...opened.plain, 'offline', 'custodians'],
      });
      return `Opened until ${opened.expiresAt}; ${opened.notified.length} super admins notified.`;
    });
  }
  return withAuditedAdminTx(database, context, async (tx, audit) => {
    const closed = await closeBreakGlass(tx, {
      closedBy: null,
      cause: 'closed',
      audit: (entry) =>
        audit(
          entry.action === 'breakglass.close'
            ? {
                ...entry,
                after: { ...entry.after, offline: true, custodians },
                plain: [...(entry.plain ?? []), 'offline', 'custodians'],
              }
            : entry,
        ),
    });
    return `Closed; ${closed.sessionsEnded} sessions ended; incident ${closed.incidentId}.`;
  });
};

/** The whole command; returns the exit code (0 done, 1 refused, 2 wrong arguments). */
export const runBreakGlass = async (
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
  const database = createDatabase({
    url,
    surface: 'admin',
    appEnv: command.env,
    max: 1,
    applicationName: 'break-glass',
  });
  try {
    const reported = await assertAppEnv(database);
    if (reported !== command.env) {
      io.err(`refused: --env is ${command.env} but the database reports ${reported || 'nothing'}`);
      return 1;
    }
    io.out(await runCommand(database, command));
    return 0;
  } catch (error) {
    if (error instanceof BreakGlassRefused) {
      io.err(`refused: ${REFUSALS[error.refusal]}`);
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

if (import.meta.main) process.exit(await runBreakGlass(Bun.argv.slice(2)));
