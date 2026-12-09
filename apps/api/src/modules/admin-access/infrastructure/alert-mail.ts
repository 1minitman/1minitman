import { enqueueNotification, type Tx } from '@1minitman/db';
import { adminUsers } from '@1minitman/db/schema';
import { eq } from 'drizzle-orm';
import type { FieldCipher } from '../../../platform/crypto';
import type { Logger } from '../../../platform/logger';
import type { AlertRule } from '../application/security-alerts';
import { emailDigest, INVITE_RECIPIENT_COLUMN, STAFF_LOCALE } from './admin-management-executors';

// N38, the staff security alert e-mail (GAP-MOD01-07, DEC-008, TRX-109; TRX-121 (6)): queued
// through the outbox in the alert's own transaction, by the rules N37 set (MOD-01-API-08,
// TRX-120): the address sealed for the admin's id (`recipient_ref_id`) in `recipient_enc`, its
// digest in `recipient_hash`, the staff locale. `notifications.deliver` sends it.

/** The staff security alert template (migration 0009). */
export const ALERT_TEMPLATE = 'N38';

/** The outbox dedupe key of an alert's e-mail: one e-mail per alert. */
export const alertMailKey = (alertId: string) => `admin_security_alert:${alertId}`;

/**
 * Queues N38 for the admin an alert names, inside the alert's transaction; false when nothing
 * was queued. Spray names no admin and sends none (its managers have the bell row).
 */
export type AlertMailer = (
  tx: Tx,
  alert: { id: string; rule: AlertRule; adminId: string },
) => Promise<boolean>;

/**
 * Without the field key the address cannot be sealed: the e-mail is skipped and logged, and the
 * alert is still raised, since a rule never stops the sign-in (TRX-121 (6)).
 */
export const createAlertMailer =
  (cipher: FieldCipher, logger?: Pick<Logger, 'warn'>): AlertMailer =>
  async (tx, alert) => {
    const [admin] = await tx
      .select({ email: adminUsers.email })
      .from(adminUsers)
      .where(eq(adminUsers.id, alert.adminId));
    if (!admin) return false;
    const email = admin.email.toLowerCase();
    let addressEncrypted: Uint8Array;
    try {
      addressEncrypted = await cipher.encrypt(
        INVITE_RECIPIENT_COLUMN,
        alert.adminId,
        new TextEncoder().encode(email),
      );
    } catch {
      logger?.warn('security alert e-mail not queued: no field key', { alert_id: alert.id });
      return false;
    }
    // Only identifiers: the e-mail names the rule and links to the security page, where the
    // admin reads the alert.
    await enqueueNotification(tx, {
      templateCode: ALERT_TEMPLATE,
      recipient: {
        kind: 'admin',
        channel: 'email',
        addressEncrypted,
        addressHash: emailDigest(email),
        sourceId: alert.adminId,
      },
      locale: STAFF_LOCALE,
      params: { alert_id: alert.id, rule: alert.rule },
      dedupeKey: alertMailKey(alert.id),
    });
    return true;
  };
