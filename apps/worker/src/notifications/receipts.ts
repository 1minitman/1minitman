import type { Tx } from '@1minitman/db';
import {
  EXPO_RECEIPT_KEPT_MS,
  EXPO_RECEIPT_READY_AFTER_MS,
  EXPO_RECEIPTS_MAX,
  type PushReceipt,
  type PushSender,
} from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import type { RunTx } from './deliver';
import { nowOf, type Clock } from './throttle';

// Push receipts (MOD-11-WRK-02c, TRX-193). Expo answers a send with one ticket per device and
// reports later, by receipt, whether the platform's push service took it. The receipts pass reads
// back the tickets of `notification_push_tickets` (migration 0044) that are old enough to have a
// receipt, asks Expo for them in one call, and writes what came back:
//
// - `ok`: the ticket's receipt is `ok`, the token's `last_success_at` moves on, and the
//   notification goes `sent` → `delivered` (only from `sent`: never back from `opened` or
//   `failed`). One delivered device is enough.
// - an error: the ticket keeps the vendor's code. `device_not_registered` deactivates the token
//   (rule 12); other codes are kept and counted, and the notification stays `sent`.
// - no receipt yet: nothing is written; a later pass asks again. A ticket still unanswered once
//   Expo no longer keeps its receipt is `expired`.
//
// The timing and batch figures are Expo's, kept in packages/messaging (GAP-MOD11-75).
//
// Locks. The vendor call holds no transaction. The write transaction:
//   1. takes `pg_try_advisory_xact_lock('ntr:receipts')`: two passes never write at once; a pass
//      that finds the lock taken writes nothing (the other pass holds the same receipts);
//   2. locks the answered tickets and their tokens with `FOR UPDATE SKIP LOCKED`, never waiting:
//      a deliver run's result transaction writes the same tokens in its own order, so waiting on
//      one could close a cycle. A ticket whose token is busy is left unanswered for the next pass;
//   3. then writes tickets, tokens and notifications (`sent` rows, which no deliver run locks).
// So the pass never waits on a lock a deliver run holds.

/** What one pass did, for the job's summary. Ids and counts only (rule 23). */
export interface ReceiptCounts {
  /** Tickets whose receipt was written. */
  checked: number;
  /** Notifications moved `sent` → `delivered`. */
  delivered: number;
  /** Tokens deactivated (rule 12). */
  invalidated: number;
  /** Tickets with no receipt after Expo stopped keeping it. */
  expired: number;
  /** Receipts that came back with an error code, by code. */
  errors: Record<string, number>;
  /** Another pass held the write lock, or the vendor call failed: nothing was written. */
  skipped?: 'busy' | 'vendor_failed';
}

/**
 * A Postgres array literal, as deliver.ts passes arrays: drizzle would bind a JS array as one
 * parameter per element. Only uuids and vendor codes (`^[a-z_]+$`) are passed, never free text.
 */
const arrayOf = (values: readonly string[]) => `{${values.join(',')}}`;

const msInterval = (ms: number) => sql`${`${ms} milliseconds`}::interval`;

const rows = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

/** The oldest tickets due a receipt, at most one vendor call's worth. No lock. */
const dueTickets = (tx: Tx, clock: Clock) =>
  rows<{ id: string; ticket_id: string }>(
    tx,
    sql`
      SELECT id, ticket_id FROM notification_push_tickets
       WHERE receipt_status IS NULL AND ticket_id IS NOT NULL AND ticket_status = 'ok'
         AND created_at <= ${nowOf(clock)} - ${msInterval(EXPO_RECEIPT_READY_AFTER_MS)}
         AND created_at >= ${nowOf(clock)} - ${msInterval(EXPO_RECEIPT_KEPT_MS)}
       ORDER BY created_at, id
       LIMIT ${EXPO_RECEIPTS_MAX}`,
  );

const statusOf = (receipt: PushReceipt) => (receipt.status === 'ok' ? 'ok' : receipt.error);

/** Writes the answered receipts, and expires what Expo no longer keeps. See "Locks" above. */
const write = (
  tx: Tx,
  clock: Clock,
  answered: { id: string; status: string }[],
): Promise<ReceiptCounts> =>
  (async () => {
    const counts: ReceiptCounts = {
      checked: 0,
      delivered: 0,
      invalidated: 0,
      expired: 0,
      errors: {},
    };
    const [lock] = await rows<{ held: boolean }>(
      tx,
      sql`SELECT pg_try_advisory_xact_lock(hashtext('ntr:receipts')) AS held`,
    );
    if (!lock?.held) return { ...counts, skipped: 'busy' as const };

    counts.expired = (
      await rows<{ id: string }>(
        tx,
        sql`
          UPDATE notification_push_tickets
             SET receipt_status = 'expired', checked_at = ${nowOf(clock)}
           WHERE receipt_status IS NULL AND ticket_id IS NOT NULL AND ticket_status = 'ok'
             AND created_at < ${nowOf(clock)} - ${msInterval(EXPO_RECEIPT_KEPT_MS)}
       RETURNING id`,
      )
    ).length;
    if (answered.length === 0) return counts;

    const input = JSON.stringify(answered);
    // Answered, still unanswered tickets whose token could be locked without waiting.
    const kept = await rows<{
      id: string;
      notification_id: string;
      push_token_id: string;
      status: string;
    }>(
      tx,
      sql`
        WITH answer AS (
          SELECT * FROM jsonb_to_recordset(${input}::jsonb) AS a(id uuid, status text)
        ), ticket AS (
          SELECT t.id, t.notification_id, t.push_token_id, a.status
            FROM notification_push_tickets t JOIN answer a ON a.id = t.id
           WHERE t.receipt_status IS NULL
             FOR UPDATE OF t SKIP LOCKED
        ), token AS (
          SELECT p.id FROM push_tokens p
           WHERE p.id IN (SELECT push_token_id FROM ticket)
             FOR UPDATE SKIP LOCKED
        )
        SELECT ticket.* FROM ticket JOIN token ON token.id = ticket.push_token_id`,
    );
    if (kept.length === 0) return counts;
    const ids = kept.map((k) => k.id);
    const statuses = kept.map((k) => k.status);
    await tx.execute(sql`
      UPDATE notification_push_tickets t
         SET receipt_status = k.status, checked_at = ${nowOf(clock)}
        FROM unnest(${arrayOf(ids)}::uuid[], ${arrayOf(statuses)}::text[]) AS k(id, status)
       WHERE t.id = k.id`);
    counts.checked = kept.length;

    const okTokens = [
      ...new Set(kept.filter((k) => k.status === 'ok').map((k) => k.push_token_id)),
    ];
    const goneTokens = [
      ...new Set(
        kept.filter((k) => k.status === 'device_not_registered').map((k) => k.push_token_id),
      ),
    ];
    if (okTokens.length > 0) {
      await tx.execute(sql`
        UPDATE push_tokens SET last_success_at = greatest(last_success_at, ${nowOf(clock)})
         WHERE id = ANY(${arrayOf(okTokens)}::uuid[]) AND invalidated_at IS NULL`);
    }
    if (goneTokens.length > 0) {
      // Rule 12: the vendor says the device is gone; never sent to again.
      counts.invalidated = (
        await rows<{ id: string }>(
          tx,
          sql`
            UPDATE push_tokens SET is_active = false, invalidated_at = ${nowOf(clock)}
             WHERE id = ANY(${arrayOf(goneTokens)}::uuid[]) AND invalidated_at IS NULL
         RETURNING id`,
        )
      ).length;
    }
    const delivered = [
      ...new Set(kept.filter((k) => k.status === 'ok').map((k) => k.notification_id)),
    ];
    if (delivered.length > 0) {
      counts.delivered = (
        await rows<{ id: string }>(
          tx,
          sql`
            UPDATE notifications SET status = 'delivered'
             WHERE id = ANY(${arrayOf(delivered)}::uuid[]) AND status = 'sent'
         RETURNING id`,
        )
      ).length;
    }
    for (const k of kept) {
      if (k.status !== 'ok') counts.errors[k.status] = (counts.errors[k.status] ?? 0) + 1;
    }
    return counts;
  })();

/**
 * One receipts pass: the oldest due tickets, one vendor call bounded by `signal`, one write.
 * Null when there is no sender with receipts. A vendor failure writes nothing but the expiries.
 */
export const checkReceipts = async (
  run: RunTx,
  push: PushSender | null | undefined,
  options: { clock?: Clock; signal?: AbortSignal } = {},
): Promise<ReceiptCounts | null> => {
  if (!push?.receipts) return null;
  const { clock } = options;
  const due = await run((tx) => dueTickets(tx, clock));
  let answered: { id: string; status: string }[] = [];
  let failed = false;
  if (due.length > 0) {
    try {
      const found = await push.receipts(
        due.map((d) => d.ticket_id),
        { signal: options.signal },
      );
      answered = due.flatMap((d) => {
        const receipt = found.get(d.ticket_id);
        return receipt ? [{ id: d.id, status: statusOf(receipt) }] : [];
      });
    } catch {
      failed = true;
    }
  }
  const counts = await run((tx) => write(tx, clock, answered));
  return failed && !counts.skipped ? { ...counts, skipped: 'vendor_failed' } : counts;
};
