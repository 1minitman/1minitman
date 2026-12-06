import type { EnqueueNotification, EnqueueResult, Tx } from '@1minitman/db';

export type { EmailSender, SmsSender } from '@1minitman/messaging';
export type { EnqueueNotification, EnqueueResult };

/**
 * The enqueue port: the only way a module sends a notification (MOD-11 plan section 4.2).
 * `enqueue()` takes the transaction that makes the change and writes one `notifications` row per
 * channel of the template in it, so a rolled-back change sends nothing (MOD-11 rule 1)
 * [TR §4.2]. Delivery is the worker's job (`notifications.deliver`); nothing is sent here.
 */
export interface NotificationOutbox {
  enqueue(tx: Tx, notification: EnqueueNotification): Promise<EnqueueResult>;
}
