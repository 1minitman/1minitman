import { createHash } from 'node:crypto';
import type { Database } from '@1minitman/db';
import { putObject, type ObjectTarget } from '@1minitman/storage';
import type { FailureNotifier } from '../platform/failure-notifier';
import type { Logger } from '../platform/logger';
import { raiseStuckItems } from '../platform/stuck-items';
import { renderTextPdf } from './invoice-pdf';

// P-1330 (TRX-1104; GAP-MOD10-81, decided by the coordinator on 15 Dec 2026: no new dependency,
// the invoice writer renders it). ADM A20's evidence pack "as a PDF". A dispute an admin declined
// has its kept sections final (`evidence_sections`, `included: true`, P-0525), so each declined
// dispute without a PDF is rendered once, as the second pass of `invoices.render`'s run
// (coordinator, 30 Dec 2026: no new job, no migration), stored in the private evidence bucket
// (the evidence token, P-1055 and P-1258: `originals` until R2_BUCKET_EVIDENCE is set) at
// `disputes/<dispute id>/evidence-<decided at, ms>.pdf`, and `disputes.evidence_pdf_storage_key`
// is set. A failed render or upload leaves it empty and the next run tries again.
// Content: the dispute's own row (id, provider reference, reason, amount, due date, decision
// time) and, for each kept section, its facts. The facts are P-0525's: facts and counts only, no
// member name, e-mail, IP address, user agent or message text, tickets by reference. Nothing else
// is read. The labels are the section and fact keys: the PDF goes to the processor, not to a
// member, so it carries no member copy. Each render logs the field names it printed, never values.
// Retention: nothing deletes disputes (`ON DELETE RESTRICT`, no retention part, PII none in
// 1MM-DB-06), so the PDF lives with its row; the period is the owner's (GAP-MOD10-126).
// P-1356 (TRX-1131, migration 0367): the pass takes never-tried disputes first, then the longest
// untried, so failing ones never block the rest; five failures in a row raise one alert.

/** Disputes rendered per run. */
export const DISPUTE_PACK_BATCH = 50;

/**
 * P-1356 (TRX-1131): failed renders in a row after which a dispute raises one `job.failed`
 * (`item_stuck`, `dispute-pack:<id>`). A code constant, not a setting (coordinator, 31 Dec 2026).
 */
export const DISPUTE_PACK_ALERT_AFTER = 5;

/** The job whose second pass renders the packs, as its alerts name it. */
export const DISPUTE_PACK_JOB = 'invoices.render';
/** The longest printed line, in characters; longer values continue on the next line. */
const WIDTH = 90;

export interface DisputePackRow {
  id: string;
  provider_dispute_id: string;
  reason: string;
  amount_usd_cents: number;
  evidence_due_by: string | null;
  decided_at: string;
  evidence_sections: unknown;
}

interface Section {
  key: string;
  recorded: boolean;
  included: boolean;
  facts: Record<string, unknown>;
}

const isSection = (value: unknown): value is Section =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Section).key === 'string' &&
  (value as Section).included === true;

/** Each leaf of a fact, as a dotted path and its printed value. */
const leaves = (value: unknown, path: string): [string, string][] => {
  if (Array.isArray(value)) {
    if (value.length === 0) return [[path, '[]']];
    return value.flatMap((item, i) => leaves(item, `${path}.${i}`));
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return [[path, '{}']];
    return entries.flatMap(([k, v]) => leaves(v, `${path}.${k}`));
  }
  return [[path, value === null || value === undefined ? 'none' : String(value)]];
};

const wrapped = (size: number, text: string): [number, string][] => {
  const out: [number, string][] = [];
  for (let at = 0; at < text.length || at === 0; at += WIDTH) {
    out.push([size, (at === 0 ? '' : '    ') + text.slice(at, at + WIDTH)]);
    if (text.length === 0) break;
  }
  return out;
};

/** The printed lines and the field names printed (for the log). */
export const disputePackLines = (
  row: DisputePackRow,
): { lines: [number, string][]; fields: string[] } => {
  const head: [string, string][] = [
    ['dispute_id', row.id],
    ['provider_dispute_id', row.provider_dispute_id],
    ['reason', row.reason],
    ['amount_usd_cents', String(row.amount_usd_cents)],
    ['evidence_due_by', row.evidence_due_by ?? 'none'],
    ['decided_at', row.decided_at],
  ];
  const fields = head.map(([k]) => k);
  const lines: [number, string][] = [
    [16, 'evidence_pack'],
    [11, ''],
  ];
  for (const [k, v] of head) lines.push(...wrapped(11, `${k}: ${v}`));
  const sections = Array.isArray(row.evidence_sections)
    ? row.evidence_sections.filter(isSection)
    : [];
  for (const section of sections) {
    lines.push([11, ''], [13, `section: ${section.key}`]);
    lines.push([11, `recorded: ${section.recorded ? 'true' : 'false'}`]);
    fields.push(`${section.key}.recorded`);
    for (const [path, value] of leaves(section.facts ?? {}, section.key)) {
      lines.push(...wrapped(11, `${path}: ${value}`));
      fields.push(path);
    }
  }
  return { lines, fields };
};

/** Where a dispute's evidence pack PDF is stored. */
export const disputePackKey = (disputeId: string, decidedAt: Date): string =>
  `disputes/${disputeId}/evidence-${decidedAt.getTime()}.pdf`;

export interface DisputePacksOutcome {
  rendered: number;
  failed: number;
}

/** The second pass of `invoices.render`: each declined dispute without a PDF. */
export const runDisputePacks = async (
  deps: {
    database: Database;
    /** The evidence bucket; null when storage is not configured (nothing is rendered). */
    target: ObjectTarget | null;
    /** A render that printed: the dispute id and the field names, never values. */
    onRendered?(disputeId: string, fields: string[]): void;
    onRenderFailed?(disputeId: string, error: unknown): void;
    /** P-1356: raises the alert of a dispute that keeps failing; absent, none is raised. */
    notifier?: FailureNotifier;
    logger?: Logger;
  },
  {
    signal,
    onlyDisputes,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these disputes and no others. */
    onlyDisputes?: readonly string[];
  } = {},
): Promise<DisputePacksOutcome> => {
  const outcome: DisputePacksOutcome = { rendered: 0, failed: 0 };
  if (!deps.target) return outcome;
  const sql = deps.database.sql;
  const scoped = onlyDisputes ? sql`AND d.id = ANY(${[...onlyDisputes]}::uuid[])` : sql``;
  const due = await sql<DisputePackRow[]>`
    SELECT d.id::text AS id, d.provider_dispute_id, d.reason,
           d.amount_usd_cents::int AS amount_usd_cents,
           to_char(d.evidence_due_by AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS evidence_due_by,
           to_char(d.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS decided_at,
           d.evidence_sections
      FROM disputes d
     WHERE d.decision = 'declined' AND d.decided_at IS NOT NULL
       AND d.evidence_pdf_storage_key IS NULL ${scoped}
     -- P-1356: never tried first, then the longest untried, so failing ones never block the rest.
     ORDER BY d.evidence_pdf_attempted_at NULLS FIRST, d.decided_at, d.id
     LIMIT ${DISPUTE_PACK_BATCH}`;
  const stuck: string[] = [];
  for (const row of due) {
    if (signal?.aborted) break;
    await sql`UPDATE disputes SET evidence_pdf_attempted_at = now() WHERE id = ${row.id}::uuid`;
    try {
      const { lines, fields } = disputePackLines(row);
      const bytes = renderTextPdf(lines);
      const key = disputePackKey(row.id, new Date(row.decided_at));
      await putObject(
        deps.target,
        key,
        {
          file: new Blob([bytes]),
          sha256: createHash('sha256').update(bytes).digest('hex'),
          contentType: 'application/pdf',
        },
        signal ? { signal } : {},
      );
      await sql`
        UPDATE disputes SET evidence_pdf_storage_key = ${key}, evidence_pdf_failures = 0
         WHERE id = ${row.id}::uuid AND evidence_pdf_storage_key IS NULL`;
      outcome.rendered += 1;
      deps.onRendered?.(row.id, fields);
    } catch (error) {
      outcome.failed += 1;
      deps.onRenderFailed?.(row.id, error);
      const [counted] = await sql<{ failures: number }[]>`
        UPDATE disputes SET evidence_pdf_failures = LEAST(evidence_pdf_failures + 1, 32767)
         WHERE id = ${row.id}::uuid RETURNING evidence_pdf_failures AS failures`;
      // At the mark and on every later failure: the dedupe key keeps it to one alert, and one that
      // could not be written is tried again with the next failure.
      if ((counted?.failures ?? 0) >= DISPUTE_PACK_ALERT_AFTER)
        stuck.push(`dispute-pack:${row.id}`);
    }
  }
  if (deps.notifier && stuck.length > 0) {
    await raiseStuckItems(deps.notifier, DISPUTE_PACK_JOB, stuck, deps.logger);
  }
  return outcome;
};
