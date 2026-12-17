import type { WebUploadPurpose } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// The `web_uploads` row of a website upload (MOD-14-API-06, P-0562; TRX-347): `pending` until
// MOD-14-WRK-01 scans it; a row whose file never arrives is cleared by `web_uploads.purge`.

export interface WebUploadStore {
  /** A pending row for a quarantined object; answers its id. */
  create(input: {
    purpose: WebUploadPurpose;
    storageKey: string;
    mimeType: string;
    bytes: number;
    urlExpiresAt: Date;
  }): Promise<string>;
}

export const postgresWebUploadStore = (database: Database): WebUploadStore => ({
  async create(input) {
    const rows = (await database.db.execute(sql`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, upload_url_expires_at)
      VALUES (${input.purpose}, ${input.storageKey}, ${input.mimeType}, ${input.bytes},
              ${input.urlExpiresAt.toISOString()}::timestamptz)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return rows[0]!.id;
  },
});
