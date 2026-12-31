import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import {
  adminNotifications,
  adminSecurityAlerts,
  adminSessions,
  adminUsers,
  remoteConfig,
  securityIncidents,
} from '@1minitman/db/schema';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import {
  SECURITY_ALERT_EVENT,
  type AlertRow,
  type AlertRule,
  type AlertsRepository,
  type RaisedAlert,
  type Responder,
} from '../application/security-alerts';
import type { ApprovalAuditFn } from '../application/approval-registry';
import type { Caller } from '../application/sign-in-ports';
import {
  localTime,
  lockHours,
  lookbackDays,
  networkPrefix,
  offHours,
  repeatedFailures,
  spray,
  withinOffHours,
} from '../domain/alert-settings';
import type { AlertMailer } from './alert-mail';
import { withAuditedAdminTx, type AuditContext } from './audit-writer';
import { liveSessionAt } from './live-session';
import { inetOrNull } from '../../../platform/inet';

// The database side of the sign-in alerts (MOD-01-API-09 (a), [ADM A03], rules 22 and 23,
// TRX-121). Each alert is one audited transaction: the alert row, a bell row for every
// recipient and `security.alert.create`. Who hears it on the stream is told after the commit.

/** The permission whose holders hear every alert and may answer any (rule 22). */
export const ALERT_MANAGER_PERMISSION = 'admins.manage';

/** Where the bell sends each recipient: the admin to their own security page. */
const OWN_LINK = ADMIN_NOTICE_LINKS.ownSecurity();
const MANAGER_LINK = ADMIN_NOTICE_LINKS.sessions();

/** The incident "This wasn't me" opens [ADM A03]; MOD-17 manages it from there. */
const INCIDENT = {
  title: 'Admin account reported compromised',
  severity: 2,
  category: 'account_takeover',
} as const;

/** `GET /security-alerts`: newest first. Cursors issued as `created_at` keep paging (TRX-124). */
export const securityAlertList = defineKeysetList({
  list: 'admin.security_alerts',
  sorts: {
    'created_at:desc': {
      column: adminSecurityAlerts.createdAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  formerly: { 'created_at:desc': 'created_at' },
  id: adminSecurityAlerts.id,
});

const alertColumns = {
  id: adminSecurityAlerts.id,
  rule: adminSecurityAlerts.rule,
  adminId: adminSecurityAlerts.adminId,
  ip: sql<string | null>`host(${adminSecurityAlerts.ip})`,
  ipPrefix: sql<string | null>`(${adminSecurityAlerts.ipPrefix})::text`,
  country: adminSecurityAlerts.country,
  city: adminSecurityAlerts.city,
  evidence: adminSecurityAlerts.evidence,
  status: adminSecurityAlerts.status,
  respondedBy: adminSecurityAlerts.respondedBy,
  respondedAt: adminSecurityAlerts.respondedAt,
  incidentId: adminSecurityAlerts.incidentId,
  createdAt: adminSecurityAlerts.createdAt,
};

/** A refusal inside an audited transaction: it must roll back, so it is thrown. */
class Refused extends Error {
  constructor(readonly reason: 'not_found' | 'answered' | 'no_admin' | 'lock_setting_missing') {
    super(reason);
  }
}

/** Nothing to raise after all (another request raised it first): roll back quietly. */
class Duplicate extends Error {}

/** A rule's alert is written by the platform, not by the admin who signed in. */
const systemContext = (caller: Caller): AuditContext => ({
  actorKind: 'system',
  ...(caller.requestId ? { requestId: caller.requestId } : {}),
});

const responderContext = (responder: Responder): AuditContext => ({
  actorKind: 'admin',
  adminId: responder.adminId,
  sessionId: responder.sessionId,
  ...(responder.permissionKey ? { permissionKey: responder.permissionKey } : {}),
  ...(responder.reason ? { reason: responder.reason } : {}),
  ...(responder.caller.ip ? { ip: responder.caller.ip } : {}),
  ...(responder.caller.userAgent ? { userAgent: responder.caller.userAgent } : {}),
  ...(responder.caller.requestId ? { requestId: responder.caller.requestId } : {}),
});

export interface AlertInput {
  rule: AlertRule;
  adminId: string | null;
  ip: string | null;
  ipPrefix?: string | null;
  country?: string | null;
  evidence: Record<string, unknown>;
  /**
   * One alert per key and window: the key is locked for the transaction, then `exists` is
   * checked again, so two requests at once raise it once.
   */
  once?: { key: string; exists: SQL };
}

/**
 * The admin concerned (except for spray, which names none) and every holder of the manager key
 * in global scope: those who may read every alert (`manages`).
 */
const recipientsOf = async (tx: Tx, adminId: string | null): Promise<string[]> => {
  const rows = await tx.execute<{ admin_id: string }>(sql`
    SELECT DISTINCT admin_id FROM v_admin_effective_permissions
     WHERE permission_key = ${ALERT_MANAGER_PERMISSION} AND scope_kind = 'global'`);
  const managers = rows.map((r) => r.admin_id);
  return adminId ? [adminId, ...managers.filter((id) => id !== adminId)] : managers;
};

/**
 * Writes one alert in `tx`: the alert, its bell rows, its N38 e-mail (with `mail`) and its audit
 * row. Exported for the approval of a trusted device, which raises `new_trusted_device` in the
 * approval's own transaction (GAP-MOD01-59); the caller announces it after the commit.
 */
export const writeAlert = async (
  tx: Tx,
  audit: ApprovalAuditFn,
  input: Omit<AlertInput, 'once'>,
  mail?: AlertMailer,
): Promise<RaisedAlert> => {
  const [alert] = await tx
    .insert(adminSecurityAlerts)
    .values({
      rule: input.rule,
      adminId: input.adminId,
      ...(input.ip ? { ip: input.ip } : {}),
      ...(input.ipPrefix ? { ipPrefix: input.ipPrefix } : {}),
      ...(input.country ? { country: input.country } : {}),
      evidence: input.evidence,
    })
    .returning({ id: adminSecurityAlerts.id });
  const recipients = await recipientsOf(tx, input.rule === 'spray' ? null : input.adminId);
  if (recipients.length > 0) {
    // The title is the rule, an identifier; the console words it by type and rule.
    await tx
      .insert(adminNotifications)
      .values(
        recipients.map((adminId) => ({
          adminId,
          type: SECURITY_ALERT_EVENT,
          priority: 1,
          title: input.rule,
          link: adminId === input.adminId ? OWN_LINK : MANAGER_LINK,
          dedupeKey: alert!.id,
        })),
      )
      .onConflictDoNothing();
  }
  // The e-mail goes to the admin the alert names; spray names none (GAP-MOD01-07).
  const emailed =
    mail && input.adminId && input.rule !== 'spray'
      ? await mail(tx, { id: alert!.id, rule: input.rule, adminId: input.adminId })
      : false;
  await audit({
    action: 'security.alert.create',
    targetType: 'admin_security_alert',
    targetId: alert!.id,
    after: { rule: input.rule, admin_id: input.adminId, ...input.evidence, emailed },
    plain: ['rule', 'admin_id', ...Object.keys(input.evidence), 'emailed'],
  });
  return { id: alert!.id, rule: input.rule, adminId: input.adminId, recipients };
};

/**
 * Writes one alert in its own transaction (`writeAlert`); null when `once` found one already.
 * Exported for the passkey anomaly, which the sign-in repository raises inside a factor check.
 */
export const raiseAlert = async (
  database: Database,
  context: AuditContext,
  input: AlertInput,
  mail?: AlertMailer,
): Promise<RaisedAlert | null> => {
  try {
    return await withAuditedAdminTx(database, context, async (tx, audit) => {
      if (input.once) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.once.key}, 0))`);
        const [found] = await tx.execute<{ found: boolean }>(
          sql`SELECT EXISTS (${input.once.exists}) AS found`,
        );
        if (found?.found) throw new Duplicate();
      }
      return writeAlert(tx, audit, input, mail);
    });
  } catch (error) {
    if (error instanceof Duplicate) return null;
    throw error;
  }
};

export const createAlertsRepository = (
  database: Database,
  mail?: AlertMailer,
): AlertsRepository => {
  const { db } = database;
  const raiseAlertWith = (context: AuditContext, input: AlertInput) =>
    raiseAlert(database, context, input, mail);

  const settings = async (keys: string[]) => {
    const rows = await db
      .select({ key: remoteConfig.key, value: remoteConfig.value })
      .from(remoteConfig)
      .where(inArray(remoteConfig.key, keys));
    return new Map(rows.map((r) => [r.key, r.value as unknown]));
  };

  /**
   * The network of an address: its /v4 or /v6 prefix, as `cidr` text. Null for an address
   * `inet` does not take (P-1355): the rules that group by network then skip that attempt.
   */
  const networkOf = async (raw: string, prefix: { v4: number; v6: number }) => {
    const ip = inetOrNull(raw);
    if (!ip) return null;
    const [row] = await db.execute<{ network: string }>(sql`
      SELECT network(set_masklen(${ip}::inet,
               CASE family(${ip}::inet) WHEN 4 THEN ${prefix.v4}::int ELSE ${prefix.v6}::int END)
             )::text AS network`);
    return row!.network;
  };

  const repeated = async (caller: Caller, adminId: string, value: unknown) => {
    const rule = repeatedFailures(value);
    if (!rule) return null;
    // Attempts take the database clock (`created_at` default), so the window does too.
    const since = sql`now() - make_interval(mins => ${rule.windowMinutes}::int)`;
    const [row] = await db.execute<{ failures: number }>(sql`
      SELECT count(*)::int AS failures FROM admin_login_attempts
       WHERE admin_id = ${adminId}::uuid AND success = false AND created_at > ${since}`);
    const failures = row?.failures ?? 0;
    if (failures < rule.count) return null;
    return raiseAlertWith(systemContext(caller), {
      rule: 'repeated_failures',
      adminId,
      ip: caller.ip,
      country: caller.country ?? null,
      evidence: { failures, window_minutes: rule.windowMinutes },
      once: {
        key: `alert:repeated_failures:${adminId}`,
        exists: sql`SELECT 1 FROM admin_security_alerts
                     WHERE admin_id = ${adminId}::uuid AND rule = 'repeated_failures'
                       AND created_at > ${since}`,
      },
    });
  };

  const sprayed = async (caller: Caller, value: unknown, prefixValue: unknown) => {
    const rule = spray(value);
    const prefix = networkPrefix(prefixValue);
    if (!rule || !prefix || !caller.ip) return null;
    const network = await networkOf(caller.ip, prefix);
    if (!network) return null;
    const since = sql`now() - make_interval(mins => ${rule.windowMinutes}::int)`;
    const [row] = await db.execute<{ emails: number }>(sql`
      SELECT count(DISTINCT email_hash)::int AS emails FROM admin_login_attempts
       WHERE success = false AND created_at > ${since} AND ip <<= ${network}::cidr`);
    const emails = row?.emails ?? 0;
    if (emails < rule.emails) return null;
    return raiseAlertWith(systemContext(caller), {
      rule: 'spray',
      adminId: null,
      ip: caller.ip,
      ipPrefix: network,
      country: caller.country ?? null,
      evidence: { emails, window_minutes: rule.windowMinutes },
      once: {
        key: `alert:spray:${network}`,
        exists: sql`SELECT 1 FROM admin_security_alerts
                     WHERE rule = 'spray' AND ip_prefix = ${network}::cidr
                       AND created_at > ${since}`,
      },
    });
  };

  const isSuperAdmin = async (adminId: string) => {
    const [row] = await db.execute<{ held: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM admin_user_roles ur JOIN admin_roles r ON r.id = ur.role_id
         WHERE ur.admin_id = ${adminId}::uuid AND r.key = 'super_admin' AND r.archived_at IS NULL
           AND ur.revoked_at IS NULL AND (ur.expires_at IS NULL OR ur.expires_at > now())
      ) AS held`);
    return row?.held ?? false;
  };

  return {
    async afterFailure({ caller, adminId }) {
      const config = await settings([
        'admin.alerts.repeated_failures',
        'admin.alerts.spray',
        'admin.alerts.prefix',
      ]);
      const raised = [
        adminId
          ? await repeated(caller, adminId, config.get('admin.alerts.repeated_failures'))
          : null,
        await sprayed(caller, config.get('admin.alerts.spray'), config.get('admin.alerts.prefix')),
      ];
      return raised.filter((a): a is RaisedAlert => a !== null);
    },

    async alertPrefix() {
      const config = await settings(['admin.alerts.prefix']);
      return networkPrefix(config.get('admin.alerts.prefix'));
    },

    async afterSignIn({ caller, adminId, sessionId, at }) {
      const config = await settings([
        'admin.alerts.lookback_days',
        'admin.alerts.prefix',
        'admin.alerts.offhours',
      ]);
      const raised: (RaisedAlert | null)[] = [];
      const days = lookbackDays(config.get('admin.alerts.lookback_days'));
      const prefix = networkPrefix(config.get('admin.alerts.prefix'));
      const network = caller.ip && prefix ? await networkOf(caller.ip, prefix) : null;
      if (days && (network || caller.country)) {
        // "Seen" is the admin's own earlier sessions in the look-back, this one excluded; an
        // admin with none has nothing to compare, so nothing is raised (TRX-121).
        const [seen] = await db.execute<{
          with_ip: number;
          same_network: boolean;
          with_country: number;
          same_country: boolean;
        }>(sql`
          SELECT count(ip)::int AS with_ip,
                 coalesce(bool_or(ip <<= ${network}::cidr), false) AS same_network,
                 count(ip_country)::int AS with_country,
                 coalesce(bool_or(ip_country = ${caller.country ?? null}), false) AS same_country
            FROM admin_sessions
           WHERE admin_id = ${adminId}::uuid AND id <> ${sessionId}::uuid
             AND created_at > ${at.toISOString()}::timestamptz - make_interval(days => ${days}::int)`);
        if (network && seen && seen.with_ip > 0 && !seen.same_network) {
          raised.push(
            await raiseAlertWith(systemContext(caller), {
              rule: 'new_network',
              adminId,
              ip: caller.ip,
              ipPrefix: network,
              country: caller.country ?? null,
              evidence: { session_id: sessionId, lookback_days: days },
            }),
          );
        }
        if (caller.country && seen && seen.with_country > 0 && !seen.same_country) {
          raised.push(
            await raiseAlertWith(systemContext(caller), {
              rule: 'new_country',
              adminId,
              ip: caller.ip,
              country: caller.country,
              evidence: { session_id: sessionId, lookback_days: days },
            }),
          );
        }
      }
      const window = offHours(config.get('admin.alerts.offhours'));
      if (window && withinOffHours(at, window) && (await isSuperAdmin(adminId))) {
        raised.push(
          await raiseAlertWith(systemContext(caller), {
            rule: 'offhours_super_admin',
            adminId,
            ip: caller.ip,
            country: caller.country ?? null,
            evidence: {
              session_id: sessionId,
              local_time: localTime(at, window.zone).text,
              tz: window.zone,
            },
          }),
        );
      }
      return raised.filter((a): a is RaisedAlert => a !== null);
    },

    async find(alertId) {
      const [row] = await db
        .select(alertColumns)
        .from(adminSecurityAlerts)
        .where(eq(adminSecurityAlerts.id, alertId))
        .limit(1);
      return (row as AlertRow | undefined) ?? null;
    },

    async manages(adminId) {
      const [row] = await db.execute<{ held: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM v_admin_effective_permissions
           WHERE admin_id = ${adminId}::uuid AND permission_key = ${ALERT_MANAGER_PERMISSION}
             AND scope_kind = 'global'
        ) AS held`);
      return row?.held ?? false;
    },

    async list(query, filter) {
      const page = securityAlertList.plan(query);
      const conditions: (SQL | undefined)[] = [page.where];
      if (filter.adminId) conditions.push(eq(adminSecurityAlerts.adminId, filter.adminId));
      if (filter.status) conditions.push(eq(adminSecurityAlerts.status, filter.status));
      if (filter.rule) conditions.push(eq(adminSecurityAlerts.rule, filter.rule));
      const rows = await db
        .select({ ...alertColumns, cursor_key: page.key })
        .from(adminSecurityAlerts)
        .where(and(...conditions))
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      return page.toResponse(rows, ({ cursor_key: _key, ...row }) => row as AlertRow);
    },

    async respond({ responder, alertId, answer, at }) {
      try {
        return await withAuditedAdminTx(
          database,
          responderContext(responder),
          async (tx, audit) => {
            const [alert] = await tx
              .select({ adminId: adminSecurityAlerts.adminId, status: adminSecurityAlerts.status })
              .from(adminSecurityAlerts)
              .where(eq(adminSecurityAlerts.id, alertId))
              .for('update')
              .limit(1);
            if (!alert) throw new Refused('not_found');
            if (alert.status !== 'open') throw new Refused('answered');
            let endedSessionIds: string[] = [];
            let incidentId: string | null = null;
            let lockedUntil: Date | null = null;
            if (answer === 'not_me') {
              const target = alert.adminId;
              if (!target) throw new Refused('no_admin');
              const [setting] = await tx
                .select({ value: remoteConfig.value })
                .from(remoteConfig)
                .where(eq(remoteConfig.key, 'admin.security_alert_lock_hours'))
                .limit(1);
              const hours = lockHours(setting?.value);
              if (!hours) throw new Refused('lock_setting_missing');
              const [incident] = await tx
                .insert(securityIncidents)
                .values({
                  ...INCIDENT,
                  createdBy: responder.adminId,
                  // The register's own link kind for this table (TRX-477; P-1352): the incident
                  // list answers it as written, and the alert row keeps the incident's id below.
                  links: [{ kind: 'security_alert', id: alertId }],
                })
                .returning({ id: securityIncidents.id, publicRef: securityIncidents.publicRef });
              incidentId = incident!.id;
              lockedUntil = new Date(at.getTime() + hours * 3_600_000);
              await tx
                .update(adminUsers)
                .set({
                  lockedUntil,
                  lockedAt: at,
                  lockedBy: responder.adminId,
                  lockReason: 'security_alert',
                  lockIncidentId: incidentId,
                  passwordChangeRequired: true,
                })
                .where(eq(adminUsers.id, target));
              // Every session, the answering one too: the account is no longer trusted.
              const ended = await tx
                .update(adminSessions)
                .set({ revokedAt: at, revokeReason: 'admin' })
                .where(and(eq(adminSessions.adminId, target), liveSessionAt(at)))
                .returning({ id: adminSessions.id });
              endedSessionIds = ended.map((e) => e.id);
              await audit({
                action: 'security.incident.create',
                targetType: 'security_incident',
                targetId: incidentId,
                after: {
                  ...INCIDENT,
                  public_ref: incident!.publicRef,
                  admin_security_alert_id: alertId,
                },
                plain: ['title', 'severity', 'category', 'public_ref', 'admin_security_alert_id'],
              });
            }
            const [row] = await tx
              .update(adminSecurityAlerts)
              .set({
                status: answer,
                respondedBy: responder.adminId,
                respondedAt: at,
                ...(incidentId ? { incidentId } : {}),
              })
              .where(eq(adminSecurityAlerts.id, alertId))
              .returning(alertColumns);
            await audit({
              action: 'security.alert.ack',
              targetType: 'admin_security_alert',
              targetId: alertId,
              before: { status: 'open' },
              after: {
                status: answer,
                ...(incidentId
                  ? {
                      incident_id: incidentId,
                      locked_until: lockedUntil!.toISOString(),
                      sessions_ended: endedSessionIds.length,
                    }
                  : {}),
              },
              plain: ['status', 'incident_id', 'locked_until', 'sessions_ended'],
            });
            return { ok: true as const, alert: row as AlertRow, endedSessionIds };
          },
        );
      } catch (error) {
        if (error instanceof Refused) return { ok: false, reason: error.reason };
        throw error;
      }
    },
  };
};
