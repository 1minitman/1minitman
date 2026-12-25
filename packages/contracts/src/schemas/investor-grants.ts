import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';

/*
 * Investor document grants (MOD-15-API-06 grants, P-0871; TRX-646; MOD-15 rule 17; [WEB §5.5]
 * item 4, W31; rulings of api-coordinator, 24 Dec 2026). IR staff with `investors.grant_access`
 * approve one recipient's access to a `gated` investor document: the recipient gets W09 with a
 * time-limited link (`investors.grant_link_days`) and staff never see it. The address is kept only
 * as its hash; the link opens the document's file as a short-lived download, counted each time.
 */

const Instant = z.iso.datetime({ offset: true });
const EmailField = z.string().trim().min(3).max(254).pipe(z.email());

export const AdminInvestorGrantRequestSchema = z
  .object({
    recipient_email: EmailField.meta({
      description: 'Gets W09 with the link. Stored only as its hash; never shown again.',
    }),
    contact_submission_id: z.uuid().optional().meta({
      description: 'The investor enquiry this answers, when there is one (422 if unknown).',
    }),
    reason: AdminReasonSchema,
  })
  .strict()
  .meta({ id: 'AdminInvestorGrantRequest' });

export const AdminInvestorGrantRevokeSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .meta({ id: 'AdminInvestorGrantRevoke' });

export const AdminInvestorGrantSchema = z
  .object({
    id: z.uuid(),
    document_id: z.uuid(),
    contact_submission_id: z.uuid().nullable(),
    contact_reference: z.string().nullable().meta({
      description: 'The `W-n` reference of the enquiry, when the grant answers one.',
    }),
    approved_by: z.uuid(),
    link_expires_at: Instant,
    open_count: z.number().int().min(0).meta({
      description: 'Opens of the link; more than one may mean it was forwarded.',
    }),
    opened_at: Instant.nullable(),
    last_opened_at: Instant.nullable(),
    revoked_at: Instant.nullable(),
    revoked_by: z.uuid().nullable(),
    created_at: Instant,
  })
  .meta({ id: 'AdminInvestorGrant' });

export const AdminInvestorGrantListSchema = z
  .object({ items: z.array(AdminInvestorGrantSchema) })
  .meta({ id: 'AdminInvestorGrantList' });

export const InvestorDocumentOpenRequestSchema = z
  .object({
    token: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .meta({ description: 'From the W09 e-mail’s link.' }),
  })
  .meta({ id: 'InvestorDocumentOpenRequest' });

export const InvestorDocumentDownloadSchema = z
  .object({
    url: z.url().meta({
      description:
        'A signed GET that downloads the document’s file (`Content-Disposition: attachment`).',
    }),
    expires_at: Instant,
  })
  .meta({ id: 'InvestorDocumentDownload' });

export type AdminInvestorGrant = z.infer<typeof AdminInvestorGrantSchema>;
