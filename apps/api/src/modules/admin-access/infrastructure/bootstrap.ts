import type { Tx } from '@1minitman/db';
import type { ARGUMENT_COPY } from '@1minitman/i18n';
import { adminUsers } from '@1minitman/db/schema';
import { sql } from 'drizzle-orm';
import type { FieldCipher } from '../../../platform/crypto';
import {
  adminByEmail,
  allowedDomains,
  issueInvite,
  STAFF_LOCALE,
} from './admin-management-executors';
import type { AuditFn } from './audit-writer';

// The first admins (MOD-01-API-09 (d), GAP-MOD01-06, TRX-025 as refined by TRX-134): once, with
// no active super admin, two `super_admin` invites (N37 queued, the links printed for the owner)
// and the break-glass account as an invite for its custodians only (no e-mail, no grant). That
// invite, accepted with a password and a hardware passkey, seals the account `suspended`
// (`activateIfReady`); only break-glass opens it. Run by the bootstrap CLI as actor `system`.

/**
 * N37's `name` for the first admins, whom no admin invites: copy, read where it is published
 * (`ARGUMENT_COPY` of `@1minitman/i18n`, migration 0038, P-0307).
 */
export const INVITER_TEAM_KEY = 'n37.inviter.team' satisfies keyof typeof ARGUMENT_COPY;

/** The seeded role the first admins hold, globally ([TR §7.3]). */
export const BOOTSTRAP_ROLE = 'super_admin';

export type BootstrapRefusal =
  | 'super_admin_exists'
  | 'break_glass_exists'
  | 'address_in_use'
  | 'not_staff_domain'
  | 'no_staff_domains'
  | 'no_super_admin_role'
  | 'no_inviter_copy';

export class BootstrapRefused extends Error {
  override readonly name = 'BootstrapRefused';
  constructor(
    readonly refusal: BootstrapRefusal,
    readonly detail?: string,
  ) {
    super(detail ? `${refusal}: ${detail}` : refusal);
  }
}

export interface BootstrapPerson {
  /** Lower-case, as `normaliseEmail` gives it. */
  email: string;
  fullName: string;
  displayName: string;
}

export interface BootstrapInput {
  superAdmins: [BootstrapPerson, BootstrapPerson];
  breakGlass: BootstrapPerson;
  /** Where the invite links point (`ADMIN_CONSOLE_ORIGIN`). */
  consoleOrigin: string;
}

export interface BootstrapInvite {
  adminId: string;
  email: string;
  breakGlass: boolean;
  /** A secret: printed once to the owner's terminal, never logged (TRX-134). */
  url: string;
  expiresAt: Date;
}

/** The console's invite path, as N37 links it (migration 0009). */
const invitePath = (token: string) => `/invite/${token}`;

/** True when an active admin holds a live, non-break-glass global `super_admin` grant. */
const activeSuperAdminExists = async (tx: Tx): Promise<boolean> => {
  const rows = await tx.execute(sql`
    SELECT 1 FROM admin_users u
      JOIN admin_user_roles g ON g.admin_id = u.id
      JOIN admin_roles r ON r.id = g.role_id
     WHERE u.status = 'active' AND r.key = ${BOOTSTRAP_ROLE} AND g.scope_kind = 'global'
       AND g.revoked_at IS NULL AND NOT g.is_break_glass
       AND (g.expires_at IS NULL OR g.expires_at > now())
     LIMIT 1`);
  return rows.length > 0;
};

/**
 * Creates the first admins inside the caller's audited transaction; throws `BootstrapRefused`
 * (the transaction then rolls back) when it may not run. Every row is audited `admin.invite`
 * with `after.bootstrap = true`.
 */
export const bootstrapAdmins = async (
  tx: Tx,
  audit: AuditFn,
  cipher: FieldCipher,
  input: BootstrapInput,
): Promise<BootstrapInvite[]> => {
  // Two runs at once: the second waits, then sees the first's admins.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('admin.bootstrap', 0))`);
  if (await activeSuperAdminExists(tx)) throw new BootstrapRefused('super_admin_exists');
  const breakGlass = await tx.execute(sql`SELECT 1 FROM admin_users WHERE is_break_glass`);
  if (breakGlass.length > 0) throw new BootstrapRefused('break_glass_exists');
  const people = [...input.superAdmins, input.breakGlass];
  const domains = await allowedDomains(tx);
  if (!domains) throw new BootstrapRefused('no_staff_domains');
  for (const person of people) {
    if (!domains.includes(person.email.slice(person.email.lastIndexOf('@') + 1))) {
      throw new BootstrapRefused('not_staff_domain', person.email);
    }
    if (await adminByEmail(tx, person.email)) {
      throw new BootstrapRefused('address_in_use', person.email);
    }
  }
  const [role] = await tx.execute<{ id: string }>(
    sql`SELECT id::text AS id FROM admin_roles WHERE key = ${BOOTSTRAP_ROLE}`,
  );
  if (!role) throw new BootstrapRefused('no_super_admin_role');
  const [team] = await tx.execute<{ value: string }>(sql`
    SELECT value FROM i18n_strings
     WHERE key = ${INVITER_TEAM_KEY} AND locale::text = ${STAFF_LOCALE} AND status = 'published'`);
  if (!team) throw new BootstrapRefused('no_inviter_copy');

  const invites: BootstrapInvite[] = [];
  for (const person of people) {
    const isBreakGlass = person === input.breakGlass;
    const [row] = await tx
      .insert(adminUsers)
      .values({
        email: person.email,
        fullName: person.fullName,
        displayName: person.displayName,
        status: 'invited',
        isBreakGlass,
      })
      .returning({ id: adminUsers.id });
    const adminId = row!.id;
    if (!isBreakGlass) {
      await tx.execute(sql`
        INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
        VALUES (${adminId}::uuid, ${role.id}::uuid, 'global')`);
    }
    // The break-glass invite is for its custodians only: no N37 (no cipher passed).
    const { token, expiresAt } = await issueInvite(tx, isBreakGlass ? null : cipher, {
      adminId,
      email: person.email,
      approvalId: `bootstrap:${adminId}`,
      inviterName: team.value,
    });
    await audit({
      action: 'admin.invite',
      targetType: 'admin_user',
      targetId: adminId,
      after: {
        id: adminId,
        status: 'invited',
        invite_expires_at: expiresAt.toISOString(),
        roles: isBreakGlass ? [] : [{ role_key: BOOTSTRAP_ROLE, scope_kind: 'global' }],
        is_break_glass: isBreakGlass,
        bootstrap: true,
      },
      plain: ['id', 'status', 'invite_expires_at', 'roles', 'is_break_glass', 'bootstrap'],
    });
    invites.push({
      adminId,
      email: person.email,
      breakGlass: isBreakGlass,
      url: `${input.consoleOrigin}${invitePath(token)}`,
      expiresAt,
    });
  }
  return invites;
};
