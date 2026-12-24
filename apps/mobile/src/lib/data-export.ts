import { MemberDataExportLinkSchema, MemberDataExportSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import { isAppError } from './errors';

/**
 * The member's data export (LG6's calls, first used by H6; MOD-05-MOB-01 follow-up, P-0728,
 * TRX-506). Requesting and downloading both need a re-authentication within 5 minutes (rule 11,
 * ruling Q1); every account state but deleted may export (TRX-005), so a suspended or banned
 * member can.
 */

export type DataExport = z.infer<typeof MemberDataExportSchema>;
export type DataExportLink = z.infer<typeof MemberDataExportLinkSchema>;

export const DATA_EXPORT_KEY = ['me', 'export'] as const;

type Call = (
  path: string,
  init?: { params?: { header?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
/** The verbs these calls use, as `api` has them (tests pass their own). */
export interface DataExportClient {
  GET: Call;
  POST: Call;
}

export interface DataExportCalls {
  /** `POST /v1/me/export`; the key is kept across the re-authentication retry. */
  request: (idempotencyKey: string) => Promise<DataExport>;
  /** `GET /v1/me/export`: the latest request, or null when the member never asked (404). */
  latest: () => Promise<DataExport | null>;
  /** `POST /v1/me/export/download-link`: a signed link of at most 5 minutes. */
  downloadLink: () => Promise<DataExportLink>;
}

export const createDataExportCalls = (client: DataExportClient): DataExportCalls => ({
  request: async (idempotencyKey) =>
    parseResponse(
      MemberDataExportSchema,
      (
        await client.POST('/v1/me/export', {
          params: { header: { 'idempotency-key': idempotencyKey } },
        })
      ).data,
    ),
  latest: async () => {
    try {
      return parseResponse(MemberDataExportSchema, (await client.GET('/v1/me/export')).data);
    } catch (thrown) {
      if (isAppError(thrown) && thrown.reason === 'not_found') return null;
      throw thrown;
    }
  },
  downloadLink: async () =>
    parseResponse(
      MemberDataExportLinkSchema,
      (await client.POST('/v1/me/export/download-link', {})).data,
    ),
});

export const dataExportCalls = createDataExportCalls(api as unknown as DataExportClient);

/** The storage host signed links use (`https://<account>.r2.cloudflarestorage.com/…`). */
export const DOWNLOAD_HOST_SUFFIX = '.r2.cloudflarestorage.com';

/**
 * The link to open, or null: https on the object store only (coordinator, 21 Dec 2026), so an
 * answer can never send the member's browser elsewhere.
 */
export const downloadUrlOf = (link: DataExportLink): string | null => {
  try {
    const url = new URL(link.url);
    return url.protocol === 'https:' &&
      url.hostname.endsWith(DOWNLOAD_HOST_SUFFIX) &&
      url.hostname.length > DOWNLOAD_HOST_SUFFIX.length &&
      url.username === '' &&
      url.password === ''
      ? url.toString()
      : null;
  } catch {
    return null;
  }
};
