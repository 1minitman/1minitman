// Public face of the module: other code imports from here, never from inner folders.
// Slice A of MOD-11 (MOD-11-API-01): the enqueue port, the e-mail and SMS senders, and the two
// vendor webhooks, stored through the intake. Delivery is MOD-11-WRK-01.
import { enqueueNotification } from '@1minitman/db';
import { createRecordingSenders, type ConsoleSinkWriter } from '@1minitman/messaging';
import type { Logger } from '../../platform/logger';
import { unconfiguredVendor, type WebhookIntake } from '../../platform/webhooks';
import type { EmailSender, NotificationOutbox, SmsSender } from './domain/ports';
import { createResendWebhookVendor, RESEND_WEBHOOK_PATH } from './infrastructure/resend-webhook';
import { sendersFromEnv, type SenderEnv } from './infrastructure/senders';
import { createTermiiWebhookVendor, TERMII_WEBHOOK_PATH } from './infrastructure/termii-webhook';

export type { EmailSender, NotificationOutbox, SmsSender } from './domain/ports';
export type { EnqueueNotification, EnqueueResult } from './domain/ports';
export {
  createResendWebhookVendor,
  RESEND_HANDLED_EVENTS,
  RESEND_TIMESTAMP_TOLERANCE_SECONDS,
} from './infrastructure/resend-webhook';
export { createTermiiWebhookVendor } from './infrastructure/termii-webhook';
// P-1490 (GAP-MOD18-12): Twilio's status callbacks.
export {
  createTwilioStatusWebhookVendor,
  registerTwilioStatusWebhook,
  TWILIO_FINAL_STATUSES,
  TWILIO_STATUS_WEBHOOK_PATH,
  twilioStatusCallbackUrl,
} from './infrastructure/twilio-status-webhook';
// MOD-11-API-06: the A26 logs and e-mail suppressions.
export { mountLogAdminRoutes, type LogAdminDeps } from './http/log-admin-routes';
export { createDeliveryLogs, logWindow, type DeliveryLogs } from './infrastructure/delivery-logs';
// MOD-11-API-04a: the admin templates.
export { mountTemplateAdminRoutes, type TemplateAdminDeps } from './http/template-admin-routes';
export {
  mountTestDestinationRoutes,
  TEST_SEND_POLICY,
  type TestDestinationDeps,
} from './http/test-destination-routes';
export {
  adminTestCodeText,
  createTestDestinationStore,
  redisPendingTestCodes,
  type PendingTestCodes,
  type TestCodeRedis,
  type TestDestinationStore,
} from './infrastructure/test-destinations';
export {
  REQUIRED_CHANNELS_ACTION,
  registerTemplateExecutors,
} from './infrastructure/template-executors';
export {
  createTemplateRepository,
  type TemplateRepository,
} from './infrastructure/template-repository';
// MOD-11-API-05a: the admin broadcasts.
export { ESTIMATE_MAX_AGE_SETTING } from './domain/broadcasts';
export { mountBroadcastAdminRoutes, type BroadcastAdminDeps } from './http/broadcast-admin-routes';
export { registerBroadcastExecutors } from './infrastructure/broadcast-executors';
export {
  createBroadcastRepository,
  type BroadcastRepository,
} from './infrastructure/broadcast-repository';
// MOD-11-API-04b: preview and the e-mail test send.
export {
  createTemplatePreview,
  PREVIEW_LOCALES,
  type LinkBases,
  type TemplatePreview,
} from './infrastructure/template-preview';
// MOD-11-API-05c: the admin announcements.
export {
  mountAnnouncementAdminRoutes,
  type AnnouncementAdminDeps,
} from './http/announcement-admin-routes';
export {
  PUBLISH_ACTION as ANNOUNCEMENT_PUBLISH_ACTION,
  registerAnnouncementExecutors,
} from './infrastructure/announcement-executors';
export {
  createAnnouncementRepository,
  type AnnouncementRepository,
} from './infrastructure/announcement-repository';
// MOD-11-API-05c-b: the member read and dismiss.
export {
  mountAnnouncementMemberRoutes,
  type AnnouncementMemberDeps,
} from './http/announcement-member-routes';
export {
  createMemberAnnouncements,
  type MemberAnnouncements,
} from './infrastructure/member-announcements';
// MOD-11-API-02: a member's push tokens.
export {
  mountPushTokenMemberRoutes,
  type PushTokenMemberDeps,
} from './http/push-token-member-routes';
export { createMemberPushTokens, type MemberPushTokens } from './infrastructure/member-push-tokens';
// P-1384 (GAP-STD18-04): a tap on a push.
export {
  mountNotificationMemberRoutes,
  type NotificationMemberDeps,
} from './http/notification-member-routes';
export {
  createMemberNotificationOpens,
  type MemberNotificationOpens,
} from './infrastructure/member-notification-opens';
// P-0560: the member e-mail unsubscribe under /public/v1.
export {
  mountEmailUnsubscribeRoutes,
  type EmailUnsubscribeDeps,
} from './http/email-unsubscribe-routes';
// MOD-11-API-03: NT1 preferences and the D16 inbox.
export {
  mountPreferenceMemberRoutes,
  type PreferenceMemberDeps,
} from './http/preference-member-routes';
export {
  createEmailUnsubscribe,
  createMemberPreferences,
  unsubscribeTokenHash,
  type EmailUnsubscribe,
  type MemberPreferences,
} from './infrastructure/member-preferences';
export { createMemberActivity, type MemberActivity } from './infrastructure/member-activity';

/** What other modules receive (`SurfaceDeps.notifications`). */
export interface Notifications {
  /** `await notifications.outbox.enqueue(tx, { templateCode, recipient, params })`. */
  outbox: NotificationOutbox;
  /**
   * Direct senders, for the one-time codes of MOD-03 and an admin's own A25 test sends and
   * test-number code (TRX-164, P-1423): every other message goes through `outbox`. Never log what
   * is passed to them (MOD-11 rule 23).
   */
  email: EmailSender;
  sms: SmsSender;
}

export interface NotificationsEnv extends SenderEnv {
  RESEND_WEBHOOK_SECRET: string;
  TERMII_SECRET_KEY: string;
}

export interface NotificationsDeps {
  env: NotificationsEnv;
  webhooks: WebhookIntake;
  logger: Logger;
  /** Where the local console sink writes; default standard output. */
  consoleOut?: ConsoleSinkWriter;
  /** Reads `vendors.default.timeout_ms` on every send (P-1005, TRX-781). */
  sendTimeoutMs?: () => Promise<number>;
}

const notificationOutbox: NotificationOutbox = { enqueue: enqueueNotification };

/**
 * Builds the module and registers `/webhooks/resend` and `/webhooks/termii`. A vendor whose
 * signing secret is not set answers 503 `dependency_unavailable` (P-1038, L9): without the secret
 * nothing can be verified, so nothing is accepted, and the vendor keeps retrying until it is set.
 * The names of what is missing are logged once at start, never a value.
 */
export const createNotifications = ({
  env,
  webhooks,
  logger,
  consoleOut = (line) => void process.stdout.write(`${line}\n`),
  sendTimeoutMs,
}: NotificationsDeps): Notifications => {
  const unset: string[] = [];
  if (env.RESEND_WEBHOOK_SECRET) {
    webhooks.register(createResendWebhookVendor({ secret: env.RESEND_WEBHOOK_SECRET }));
  } else {
    webhooks.register(unconfiguredVendor('resend', RESEND_WEBHOOK_PATH));
    unset.push('RESEND_WEBHOOK_SECRET');
  }
  if (env.TERMII_SECRET_KEY) {
    webhooks.register(createTermiiWebhookVendor({ secretKey: env.TERMII_SECRET_KEY }));
  } else {
    webhooks.register(unconfiguredVendor('termii', TERMII_WEBHOOK_PATH));
    unset.push('TERMII_SECRET_KEY');
  }
  if (unset.length > 0 && env.APP_ENV !== 'local') {
    logger.warn('messaging webhooks are off: signing secrets not set', { missing: unset });
  }
  return { outbox: notificationOutbox, ...sendersFromEnv(env, consoleOut, sendTimeoutMs) };
};

/** For tests: the real enqueue port with senders that record and send nothing. */
export const createTestNotifications = () => {
  const recording = createRecordingSenders();
  const notifications: Notifications = {
    outbox: notificationOutbox,
    email: recording.email,
    sms: recording.sms,
  };
  return { notifications, emails: recording.emails, texts: recording.texts };
};
