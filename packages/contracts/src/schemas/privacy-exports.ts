import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, CursorQuerySchema } from './pagination';

/*
 * The member data export (DSAR) and A36 Exports (MOD-16-API-03; MOD-16 plan §3.1, §4.1, rules 11
 * and 12; [ADM A36]; TRX-063; TRX-411; coordinator rulings of 16 Dec 2026, Q1–Q7). The export file
 * itself is built, linked by N27 and purged by the worker (MOD-16-WRK-01). No schema here carries
 * the file's storage key: a member or an admin reaches the file only through a short-lived signed
 * link.
 */

/**
 * `export_status_t` [SQL], in the enum's order (MOD-16 plan §4.4). `held` waits for the
 * requester's identity (a request from the web form or e-mail); a legal hold never holds an
 * export (TRX-063, GAP-MOD16-07).
 */
export const DATA_EXPORT_STATUSES = [
  'requested',
  'building',
  'held',
  'ready',
  'expired',
  'failed',
] as const;
export type DataExportStatus = (typeof DATA_EXPORT_STATUSES)[number];

export const DataExportStatusSchema = z.enum(DATA_EXPORT_STATUSES).openapi('DataExportStatus');

const At = z.iso.datetime();
const Day = z.iso.date();

/** The member's own export row (LG6): its state and dates, never the file's storage key. */
export const MemberDataExportSchema = z
  .object({
    id: z.uuid(),
    status: DataExportStatusSchema,
    requested_on: Day.openapi({
      description: 'The day of the request: one export a day (`UNIQUE (user_id, requested_on)`).',
    }),
    requested_at: At,
    ready_at: At.nullable(),
    link_expires_at: At.nullable().openapi({
      description:
        'While ready: when the file stops being downloadable (`export.link_valid_days` after it ' +
        'was ready, at most 7 days).',
    }),
    downloaded_at: At.nullable().openapi({ description: 'The first download, once.' }),
  })
  .strict()
  .openapi('MemberDataExport');

/** A signed GET of the export file (as the console's `AdminExportLink`). */
export const MemberDataExportLinkSchema = z
  .object({
    url: z.url(),
    expires_at: At.openapi({
      description:
        'When the link ends: at most 5 minutes from now, and never after `link_expires_at`.',
    }),
  })
  .strict()
  .openapi('MemberDataExportLink');

// ---- A36 Exports (admin) --------------------------------------------------------------------

/** A size in bytes as decimal text (`bigint`), as the console's own exports give it. */
const BytesSchema = z.string().regex(/^\d{1,19}$/);

/** One `data_export_requests` row as A36 shows it: never the storage key. */
export const AdminDataExportSchema = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    status: DataExportStatusSchema,
    requested_on: Day,
    requested_at: At,
    ready_at: At.nullable(),
    bytes: BytesSchema.nullable(),
    link_expires_at: At.nullable(),
    downloaded_at: At.nullable(),
    error: z.string().nullable(),
    privacy_request_id: z.uuid().nullable(),
    privacy_request_ref: z.string().nullable().openapi({
      description: 'The linked privacy request’s public reference (`privacy_requests.public_ref`).',
    }),
  })
  .strict()
  .openapi('AdminDataExport');

export const AdminDataExportsQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    status: DataExportStatusSchema.optional(),
  })
  .openapi('AdminDataExportsQuery');

export const AdminDataExportPageSchema =
  cursorPage(AdminDataExportSchema).openapi('AdminDataExportPage');

export const AdminDataExportIdParamsSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

export const AdminPrivacyRequestIdParamsSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

/** The reason every A36 export write takes (`admin_audit_log.reason`). */
export const AdminDataExportReasonSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminDataExportReason');
