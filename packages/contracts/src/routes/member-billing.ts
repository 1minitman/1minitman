import { createRoute } from '@hono/zod-openapi';
import {
  BillingHistoryPageSchema,
  BillingRestoreSchema,
  BillingHistoryQuerySchema,
  InvoiceParamSchema,
  InvoicePdfLinkSchema,
  MemberBillingSchema,
} from '../schemas/member-billing';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// BL1 and BL2, read-only (MOD-10-API-05a, P-0510; plan §4.1; TRX-298). Every route takes the
// member access token and reads only the member's own rows (row-level security, migration 0118).

const common = {
  tags: ['Member billing'],
  security: MEMBER_TOKEN_SECURITY,
  /** 60 a minute per member (owner, 14 Dec 2026; MOD-10-DB-01). */
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.reads',
};
const json = <T>(schema: T) => ({ 'application/json': { schema } });
const AUTH_PROBLEMS = ['unauthenticated', 'session_expired', 'dependency_unavailable'] as const;

export const memberBillingRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/billing',
  summary: "The member's billing",
  description:
    'BL1: the plan, the live subscription and where it is billed, the banner the app shows, the ' +
    'saved web card (brand, last four and expiry only), the trial and the store link. 403 ' +
    '`restricted` while a restriction is live.',
  responses: {
    ...problemResponses(...AUTH_PROBLEMS, 'restricted'),
    200: { description: 'The billing state.', content: json(MemberBillingSchema) },
  },
});

export const memberBillingHistoryRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/billing/history',
  summary: "The member's payments",
  description:
    'BL2: the money ledger, newest first, with the receipt of each row once issued. Keyset ' +
    "pages. Only the deployment's own environment: sandbox rows never show in production.",
  request: { query: BillingHistoryQuerySchema },
  responses: {
    ...problemResponses(...AUTH_PROBLEMS, 'validation'),
    200: { description: 'A page of payments.', content: json(BillingHistoryPageSchema) },
  },
});

export const memberInvoicePdfRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/invoices/{id}/pdf',
  summary: 'A receipt PDF',
  description:
    "A short-lived link to one of the member's own receipts. 404 `not_found` for any other " +
    'invoice; 409 `not_rendered` while the PDF is being made.',
  request: { params: InvoiceParamSchema },
  responses: {
    ...problemResponses(...AUTH_PROBLEMS, 'validation', 'not_found', 'not_rendered'),
    200: { description: 'The link.', content: json(InvoicePdfLinkSchema) },
  },
});

export const memberBillingRestoreRoute = createRoute({
  ...common,
  /** 5 an hour per member (owner-approved, MOD-10-DB-01; GAP-MOD10-37). */
  [RATE_LIMIT_POLICY_EXTENSION]: 'billing.restore',
  method: 'post',
  path: '/billing/restore',
  summary: 'Restore store purchases',
  description:
    'BL1 "Restore purchases": the member\'s RevenueCat record is re-read by the worker within a ' +
    'minute and applied as its webhooks would be; the app re-reads BL1 on `entitlements.changed`. ' +
    'A store subscription is refreshed only if it is already known (GAP-MOD10-54). At most one ' +
    'restore runs per member per clock hour: a repeat within the hour is answered ' +
    '`already_requested` and not run again. 202 with BL1 as it stands now.',
  responses: {
    ...problemResponses(...AUTH_PROBLEMS, 'restricted'),
    202: { description: 'The restore is requested.', content: json(BillingRestoreSchema) },
  },
});
