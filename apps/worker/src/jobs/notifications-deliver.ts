import { otpSmsVendor, readVendorTimeoutSql, withWorkerTx } from '@1minitman/db';
import { readWholeSetting } from '../config/settings';
import { FAN_OUT_BATCH_SETTING, fanOutBroadcasts } from '../notifications/broadcasts';
import {
  deliverOne,
  type Channel,
  type DeliveryDeps,
  type DeliverySettings,
  type Outcome,
} from '../notifications/deliver';
import { processResendEvents } from '../notifications/resend-events';
import { processTwilioStatusEvents } from '../notifications/twilio-status-events';
import { checkReceipts, type ReceiptCounts } from '../notifications/receipts';
import {
  trustedRetryOf,
  type TrustedKind,
  type TrustedRenderer,
} from '../notifications/trusted-contacts';
import { trustedContactsPass } from '../notifications/trusted-replies';
import { defineJob } from '../platform/job';
import type { MemberEvents } from '../realtime/member-events';

/** How long one run keeps polling for new rows; the next run starts on the minute (migration 0024). */
export const RUN_MS = 50_000;
/** The pause between polls when nothing is due. */
export const POLL_MS = 2_000;
/**
 * The most one receipts pass may take (MOD-11-WRK-02c, TRX-193); it starts only when the queue is
 * empty and at least this much of the run is left, so it holds back a send that comes due
 * meanwhile by at most this budget.
 */
export const RECEIPTS_BUDGET_MS = 10_000;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

export interface DeliverJobDeps {
  /** Built when each run starts, with `vendors.default.timeout_ms` as read then (P-1005). */
  settings: (sendTimeoutMs?: number) => DeliverySettings;
  runMs?: number;
  pollMs?: number;
  now?: () => number;
  receiptsBudgetMs?: number;
  /**
   * The trusted-contact texts (MOD-13-WRK-03, P-0582): the renderer of a seeded template, and
   * (tests only) the template codes. Absent: every text waits (`template_unseeded`) until MOD-11
   * seeds the four texts (GAP-MOD13-05).
   */
  trusted?: {
    render?: TrustedRenderer;
    templates?: Readonly<Record<TrustedKind, string | null>>;
  };
  /** Tests only: the Resend event step (P-0828), to prove a failure there stops no mail. */
  resendEvents?: typeof processResendEvents;
  /** Tests only: the Twilio status step (P-1490), to prove a failure there stops no send. */
  twilioStatusEvents?: typeof processTwilioStatusEvents;
  /**
   * Tests only (P-1461): the rows each step may claim, so a test never takes a row another suite
   * left due on a shared database. Set only by test code, never from settings; a step left out
   * claims as in production. The notifications themselves: the delivery settings' own filter (P-0495).
   */
  only?: {
    broadcastIds?: readonly string[];
    resendEventIds?: readonly string[];
    trustedMessageIds?: readonly string[];
    twilioStatusEventIds?: readonly string[];
  };
  /**
   * P-1367: the member channel for `trusted_contact.updated`, opened for the run. Absent (tests),
   * no frame goes.
   */
  events?: () => MemberEvents | null;
}

/** No template is seeded yet (GAP-MOD13-05): every trusted-contact text waits. */
const unseeded: TrustedRenderer = () => Promise.resolve(null);

/**
 * `notifications.deliver` v1: e-mail (MOD-11-WRK-01a, TRX-149), SMS and in-app (MOD-11-WRK-01b,
 * TRX-151). An SMS goes through the vendor `otpSmsVendor` names at that moment (GAP-MOD02-33), at
 * most once (TRX-158). Due broadcasts are fanned out first, at the start of the run and whenever
 * a poll finds nothing due (MOD-11-API-05b, TRX-167), so an approved broadcast's rows are written
 * within seconds and then delivered like any other. Every minute (migration 0024); each run takes due rows one by one until none is left,
 * then polls every 2 s for about 50 s, so a one-time code leaves within seconds. A row left
 * waiting (no copy, no link base, no field key, no vendor key) is skipped for the rest of the run
 * and tried again by the next one; the run logs, once, which templates waited and why, and its
 * summary counts the waiting rows by reason, so rows stuck for days stay visible. After an inbox
 * row commits, the member's clients are signalled (GAP-MOD11-16); a failure there is logged with
 * the row's id only, and the badge rebuilds on read. Only ids, counts, reasons and template codes
 * are logged (rule 23). Once per run, the first time the queue is empty with enough of the run
 * left, push receipts are read back (MOD-11-WRK-02c, TRX-193), within `RECEIPTS_BUDGET_MS`.
 */
export const createNotificationsDeliver = (deps: DeliverJobDeps) =>
  defineJob({
    name: 'notifications.deliver',
    expireInSeconds: 120,
    async handle(_payload, { database, logger, signal }) {
      // P-0612: member marketing and optional e-mail sent without List-Unsubscribe, for want of
      // PUBLIC_API_URL; warned once at the end of the run.
      let withoutUnsubscribe = 0;
      // P-1005 (TRX-781): the vendor timeouts, read once when the run starts.
      const sendTimeoutMs = await readVendorTimeoutSql(database.sql, 'vendors.default.timeout_ms');
      const twilioTimeoutMs = await readVendorTimeoutSql(database.sql, 'vendors.twilio.timeout_ms');
      const settings: DeliveryDeps = {
        smsVendor: (tx) => otpSmsVendor(tx),
        sendTimeoutMs,
        ...deps.settings(sendTimeoutMs),
        unsubscribeBaseMissing: () => {
          withoutUnsubscribe += 1;
        },
      };
      const now = deps.now ?? Date.now;
      const end = now() + (deps.runMs ?? RUN_MS);
      const events = deps.events?.() ?? null;
      const skip: string[] = [];
      const counts: Record<Outcome['kind'], number> = {
        sent: 0,
        suppressed: 0,
        failed: 0,
        waiting: 0,
        held: 0,
      };
      const channels: Partial<Record<Channel, number>> = {};
      const waiting = new Map<string, Set<string>>();
      const waitingCounts: Record<string, number> = {};
      const run = <T>(fn: Parameters<typeof withWorkerTx<T>>[1]) => withWorkerTx(database, fn);
      // P-1008 (TRX-784): the fan-out batch and the trusted-contact retries, read once per run.
      const fanOutBatch = await readWholeSetting(database, FAN_OUT_BATCH_SETTING);
      const retry = await trustedRetryOf(database);
      const fanned = { batches: 0, written: 0, cancelled: 0, sent: 0 };
      const budget = deps.receiptsBudgetMs ?? RECEIPTS_BUDGET_MS;
      let receipts: ReceiptCounts | null | undefined;
      const readReceipts = async () => {
        if (receipts !== undefined || signal?.aborted || now() + budget > end) return;
        receipts = await checkReceipts(run, settings.push, {
          clock: settings.clock,
          signal: AbortSignal.timeout(budget),
        });
      };
      // MOD-13-WRK-03 (P-0582): the trusted-contact messages, the second table this job drains
      // (TRX-058): at the start of the run and whenever a poll finds nothing due.
      const trustedCounts: Record<string, number> = {};
      // MOD-13-API-07 (P-0586): the contacts' YES / STOP replies first, so a STOP stops what is
      // queued for them before the sender takes it.
      const replyCounts: Record<string, number> = {};
      const trusted = async () => {
        const step = await trustedContactsPass(
          run,
          {
            smsVendor: settings.smsVendor,
            smsSenders: settings.smsSenders,
            render: deps.trusted?.render ?? unseeded,
            linkBase: settings.siteUrl ? settings.siteUrl.replace(/\/+$/, '') : null,
            twilioTimeoutMs,
            ...(deps.trusted?.templates ? { templates: deps.trusted.templates } : {}),
            ...(settings.clock ? { now: settings.clock } : {}),
            retry,
            events,
            ...(deps.only?.trustedMessageIds ? { onlyIds: deps.only.trustedMessageIds } : {}),
          },
          () => Boolean(signal?.aborted) || now() >= end,
        );
        for (const [key, count] of Object.entries(step.replies)) {
          replyCounts[key] = (replyCounts[key] ?? 0) + count;
        }
        for (const [key, count] of Object.entries(step.messages)) {
          trustedCounts[key] = (trustedCounts[key] ?? 0) + count;
        }
      };
      const fanOut = async () => {
        const step = await fanOutBroadcasts(
          run,
          () => Boolean(signal?.aborted) || now() >= end,
          fanOutBatch,
          deps.only?.broadcastIds,
        );
        fanned.batches += step.batches;
        fanned.written += step.written;
        fanned.cancelled += step.cancelled;
        fanned.sent += step.sent;
        for (const [reason, count] of Object.entries(step.waiting)) {
          logger.warn('broadcasts left scheduled', { reason, count });
        }
      };
      // P-0828 (MOD-11 rule 13): Resend bounces and complaints become suppressions before anything
      // is sent. Isolated: a failure here is logged by kind and the run still sends.
      try {
        const resend = await (deps.resendEvents ?? processResendEvents)(
          run,
          () => Boolean(signal?.aborted) || now() >= end,
          deps.only?.resendEventIds,
        );
        if (Object.keys(resend).length > 0) logger.info('resend events applied', resend);
      } catch (error) {
        logger.warn('resend events not applied', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      // P-1490 (GAP-MOD18-12): Twilio status callbacks become the one-time codes' delivery
      // outcomes. Isolated like the Resend step: a failure is logged by kind and the run still sends.
      // A test that names no status events (`only`, an empty list) skips the step and its clock.
      const statusScope = deps.only?.twilioStatusEventIds;
      if (!statusScope || statusScope.length > 0) {
        try {
          const statuses = await (deps.twilioStatusEvents ?? processTwilioStatusEvents)(
            run,
            () => Boolean(signal?.aborted) || now() >= end,
            deps.only?.twilioStatusEventIds,
          );
          if (Object.keys(statuses).length > 0)
            logger.info('twilio status events applied', statuses);
        } catch (error) {
          logger.warn('twilio status events not applied', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      try {
        await fanOut();
        await trusted();
        while (!signal?.aborted && now() < end) {
          const delivered = await deliverOne(run, settings, skip);
          if (!delivered) {
            await readReceipts();
            await sleep(deps.pollMs ?? POLL_MS, signal);
            if (!signal?.aborted && now() < end) {
              await fanOut();
              await trusted();
            }
            continue;
          }
          counts[delivered.outcome.kind] += 1;
          channels[delivered.channel] = (channels[delivered.channel] ?? 0) + 1;
          if (delivered.inboxOf && settings.inbox) {
            await settings.inbox.changed(delivered.inboxOf).catch(() => {
              logger.warn('inbox signal failed', { notification_id: delivered.id });
            });
          }
          // A held row moved its time ahead; skipped too, in case a moved clock put it behind.
          if (delivered.outcome.kind === 'held') skip.push(delivered.id);
          if (delivered.outcome.kind === 'waiting') {
            const { reason } = delivered.outcome;
            skip.push(delivered.id);
            waiting.set(
              reason,
              (waiting.get(reason) ?? new Set<string>()).add(delivered.templateCode),
            );
            waitingCounts[reason] = (waitingCounts[reason] ?? 0) + 1;
          }
          if (delivered.outcome.kind === 'failed') {
            logger.warn('notification failed', {
              notification_id: delivered.id,
              template: delivered.templateCode,
              channel: delivered.channel,
              error: delivered.outcome.error,
            });
          }
        }
      } finally {
        settings.inbox?.close();
        events?.close();
      }
      if (receipts?.skipped) logger.warn('push receipts not read', { reason: receipts.skipped });
      if (receipts && receipts.checked + receipts.expired > 0) {
        const { skipped: _skipped, ...summary } = receipts;
        logger.info('push receipts read', summary);
      }
      if (fanned.batches + fanned.cancelled + fanned.sent > 0) {
        logger.info('broadcasts fanned out', fanned);
      }
      if (withoutUnsubscribe > 0) {
        logger.warn('e-mail sent without List-Unsubscribe: PUBLIC_API_URL is not set', {
          count: withoutUnsubscribe,
        });
      }
      for (const [reason, codes] of waiting) {
        logger.warn('notifications left queued', { reason, templates: [...codes].sort() });
      }
      if (Object.keys(replyCounts).length > 0) {
        // Counts by outcome only (rule 28).
        logger.info('trusted-contact replies', replyCounts);
      }
      if (Object.keys(trustedCounts).length > 0) {
        // Counts and reasons only: never a number, a name or a token (rule 28).
        logger.info('trusted-contact messages', trustedCounts);
      }
      if (counts.sent + counts.suppressed + counts.failed + counts.waiting + counts.held > 0) {
        logger.info('notifications delivered', {
          ...counts,
          channels,
          waiting_by_reason: waitingCounts,
        });
      }
    },
  });
