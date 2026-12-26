import { eq, sql } from 'drizzle-orm';
import {
  OutboxInputError,
  writeOutbox,
  type MemberRecipient,
  type OtherRecipient,
  type OutboxNotification,
} from './outbox';
import {
  APP_LOCALES,
  notificationTemplates,
  type AppLocale,
  type NotificationChannel,
} from './schema/notifications';
import type { Tx } from './transactions';

// The enqueue port of the notification service (MOD-11 plan section 4.2, slice A): the only way a
// module sends. It runs inside the caller's transaction and writes one `notifications` row per
// channel of the template [TR §4.2], so nothing is queued for a change that rolled back
// (MOD-11 rule 1). Whether a row is delivered (preferences, consent, suppression, quiet hours)
// is decided later by `notifications.deliver`, never here.

export interface EnqueueNotification {
  /** A code of the catalogue: `N01`…, `W01`… [DD §1]. */
  templateCode: string;
  /**
   * A member gets a row for every channel of the template. Someone who is not a member has one
   * address, so one row on that address's channel, which the template must list.
   */
  recipient: MemberRecipient | OtherRecipient;
  /** Values the template interpolates. Never a secret: the row is kept 90 days. */
  params?: Record<string, unknown>;
  /**
   * One send per recipient, key and channel (MOD-11 rule 2). Stored as `<key>:<channel>`: the
   * table allows one row per recipient and key, and a template has a row per channel.
   */
  dedupeKey?: string;
  collapseKey?: string;
  /** Not before this time; default now. */
  scheduledFor?: Date;
  /**
   * Default: the member's own locale (`users.locale`). Required for someone who is not a member.
   */
  locale?: AppLocale;
  /**
   * The member the notification is about (P-1033, TRX-809): every template that names or concerns
   * another member passes them, so a block between the two clears it (`block_member`, 0300).
   */
  actor?: string;
}

export interface EnqueueResult {
  /** Ids of the rows written. */
  ids: string[];
  /** The channels the template asked for, whether or not a dedupe key dropped the row. */
  channels: NotificationChannel[];
  /** How many rows a dedupe key dropped. */
  deduplicated: number;
  /** Set when nothing was written because the template is switched off (`is_active = false`). */
  skipped?: 'template_inactive';
}

/** The template code is not in the catalogue. A programming error, never a member's input. */
export class UnknownTemplateError extends Error {
  override readonly name = 'UnknownTemplateError';
  constructor(readonly templateCode: string) {
    super(`notification template "${templateCode}" is not in notification_templates`);
  }
}

const TEMPLATE_CODE = /^[NW][0-9]{2}$/;

const isLocale = (value: unknown): value is AppLocale =>
  (APP_LOCALES as readonly unknown[]).includes(value);

const memberLocale = async (tx: Tx, userId: string): Promise<AppLocale> => {
  const rows = await tx.execute<{ locale: string }>(
    sql`SELECT locale FROM users WHERE id = ${userId}`,
  );
  const locale = rows[0]?.locale;
  if (!isLocale(locale)) {
    throw new OutboxInputError('the member recipient does not exist, so no locale can be read');
  }
  return locale;
};

/**
 * `NotificationOutbox.enqueue()`: call it with the transaction that makes the change.
 *
 *   await withMemberTx(database, memberId, async (tx) => {
 *     await tx.insert(...);                       // the change
 *     await enqueueNotification(tx, { templateCode: 'N11', recipient: { kind: 'member', userId } });
 *   });
 */
export const enqueueNotification = async (
  tx: Tx,
  input: EnqueueNotification,
): Promise<EnqueueResult> => {
  if (!TEMPLATE_CODE.test(input.templateCode)) throw new UnknownTemplateError(input.templateCode);
  if (input.dedupeKey !== undefined && input.dedupeKey.length === 0) {
    throw new OutboxInputError('dedupeKey must not be empty');
  }
  const [template] = await tx
    .select({
      channels: notificationTemplates.channels,
      isActive: notificationTemplates.isActive,
    })
    .from(notificationTemplates)
    .where(eq(notificationTemplates.code, input.templateCode));
  if (!template) throw new UnknownTemplateError(input.templateCode);

  const { recipient } = input;
  let channels: NotificationChannel[];
  let locale: AppLocale;
  if (recipient.kind === 'member') {
    channels = [...new Set(template.channels)];
    locale = input.locale ?? (await memberLocale(tx, recipient.userId));
  } else {
    if (!template.channels.includes(recipient.channel)) {
      throw new OutboxInputError(
        `template ${input.templateCode} has no ${recipient.channel} channel for this recipient`,
      );
    }
    if (input.locale === undefined) {
      throw new OutboxInputError('a recipient who is not a member needs a locale');
    }
    channels = [recipient.channel];
    locale = input.locale;
  }
  if (!template.isActive) {
    return { ids: [], channels, deduplicated: 0, skipped: 'template_inactive' };
  }

  const common = {
    templateCode: input.templateCode,
    locale,
    params: input.params,
    collapseKey: input.collapseKey,
    scheduledFor: input.scheduledFor,
    actorUserId: input.actor,
  };
  const rows: OutboxNotification[] = channels.map((channel) => {
    const dedupeKey = input.dedupeKey === undefined ? undefined : `${input.dedupeKey}:${channel}`;
    return recipient.kind === 'member'
      ? { ...common, dedupeKey, recipient, channel }
      : { ...common, dedupeKey, recipient };
  });
  const written = await writeOutbox(tx, rows);
  return { ids: written.ids, channels, deduplicated: written.deduplicated };
};
