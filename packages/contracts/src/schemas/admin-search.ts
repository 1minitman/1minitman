import { z } from '@hono/zod-openapi';
import { boundedText } from './text';

/*
 * Admin global search (MOD-00 plan §4.1, stage B; [ADM A04]; MOD-00-API-followup-search-framework).
 * One query answers grouped results, a group per result type. Each type comes from a provider its
 * owning module registers; a type the admin may not read is left out, never refused, so the types
 * cannot be probed. The item shape and the per-type limit are recorded in GAP-MOD00-83.
 */

/**
 * Query length bounds (GAP-MOD00-82): the ceiling. The server enforces `admin.search_query_min_chars`
 * and `admin.search_query_max_chars` (P-1008, TRX-784), seeded at these values.
 */
export const ADMIN_SEARCH_QUERY_MIN = 2;
export const ADMIN_SEARCH_QUERY_MAX = 100;

/** Results per type: "max 5 per type" [ADM A04] (GAP-MOD00-83). */
export const ADMIN_SEARCH_PER_TYPE = 5;

/** A result type key, as a provider registers it (for example `admins`). */
export const ADMIN_SEARCH_TYPE_PATTERN = /^[a-z][a-z0-9_.]{0,39}$/;

export const AdminSearchQuerySchema = z.object({
  q: boundedText({ min: ADMIN_SEARCH_QUERY_MIN, max: ADMIN_SEARCH_QUERY_MAX }).openapi({
    description: `What to look for, ${ADMIN_SEARCH_QUERY_MIN} to ${ADMIN_SEARCH_QUERY_MAX} characters after trimming.`,
  }),
  types: z.string().max(400).optional().openapi({
    description:
      'Comma-separated result types to search; all the admin may read when absent. An unknown type is 422.',
  }),
});

/**
 * P-1282 (TRX-1056, GAP-MOD05-20): `POST /admin/v1/search` takes the same fields in its body, so a
 * term (an e-mail or phone typed into the box among them) never travels in a URL.
 */
export const AdminSearchRequestSchema = AdminSearchQuerySchema.openapi('AdminSearchRequest');

export const AdminSearchItemSchema = z
  .object({
    id: z.string().min(1).max(100),
    title: z.string().min(1).max(200),
    subtitle: z.string().max(200).optional(),
    /** The console route that opens the result. */
    link: z.string().startsWith('/').max(300),
  })
  .openapi('AdminSearchItem');

export const AdminSearchGroupSchema = z
  .object({
    type: z.string().regex(ADMIN_SEARCH_TYPE_PATTERN),
    items: z.array(AdminSearchItemSchema).min(1).max(ADMIN_SEARCH_PER_TYPE),
  })
  .openapi('AdminSearchGroup');

export const AdminSearchResultSchema = z
  .object({
    /** In registry order; only types the admin may read that have results. */
    groups: z.array(AdminSearchGroupSchema),
  })
  .openapi('AdminSearchResult');

export type AdminSearchItem = z.infer<typeof AdminSearchItemSchema>;
export type AdminSearchResult = z.infer<typeof AdminSearchResultSchema>;
