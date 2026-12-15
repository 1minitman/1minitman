import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { postgresWebUploadStore } from '.';

// The `web_uploads` row of a website upload on PostgreSQL, as the member API login writes it
// (MOD-14-API-06, P-0562; TRX-347): pending, unscanned, unattached; the schema's caps hold.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !ownerUrl)('web uploads on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 1 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await owner`DELETE FROM web_uploads WHERE storage_key LIKE ${`web/%/${run}-%`}`;
    await owner.end();
    await database.close();
  });

  test('a pending, unscanned, unattached row; the schema refuses what the API never sends', async () => {
    const store = postgresWebUploadStore(database);
    const expires = new Date(Date.now() + 600_000);
    const id = await store.create({
      purpose: 'safety_evidence',
      storageKey: `web/safety_evidence/${run}-1`,
      mimeType: 'image/png',
      bytes: 1234,
      urlExpiresAt: expires,
    });
    const [row] = await owner<
      {
        purpose: string;
        mime: string;
        bytes: number;
        scan: string;
        exif: boolean;
        attached: string | null;
        expires: Date;
      }[]
    >`
      SELECT purpose, mime_type AS mime, bytes, scan_status AS scan, exif_stripped AS exif,
             attached_to_id::text AS attached, upload_url_expires_at AS expires
        FROM web_uploads WHERE id = ${id}::uuid`;
    expect({ ...row, expires: row?.expires.getTime() }).toEqual({
      purpose: 'safety_evidence',
      mime: 'image/png',
      bytes: 1234,
      scan: 'pending',
      exif: false,
      attached: null,
      expires: expires.getTime(),
    });
    for (const bad of [
      { mimeType: 'video/mp4', bytes: 1 },
      { mimeType: 'image/png', bytes: 5_242_881 },
    ]) {
      const code = await store
        .create({
          purpose: 'contact_attachment',
          storageKey: `web/contact_attachment/${run}-${bad.bytes}`,
          urlExpiresAt: expires,
          ...bad,
        })
        .then(
          () => 'ok',
          (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code,
        );
      expect(code).toBe('23514');
    }
  });
});
