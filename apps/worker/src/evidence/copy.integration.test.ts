import { afterAll, describe, expect, test } from 'bun:test';
import { createDatabase } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { evidenceKeys } from './copy';

// P-1258 (TRX-1032): the evidence copy reads every evidence key on the worker's login: evidence
// media (screenshots, age-check documents), frozen copies and privacy evidence; never other media.

describe.skipIf(!databaseTestsReady || !migrationUrl)('evidenceKeys (P-1258)', () => {
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const worker = createDatabase({
    url: workerUrl ?? '',
    surface: 'worker',
    appEnv: 'local',
    max: 1,
  });
  const run = crypto.randomUUID();
  let user = '';
  afterAll(async () => {
    if (user) await owner`DELETE FROM users WHERE id = ${user}::uuid`;
    await owner.end();
    await worker.close();
  });

  test('evidence media is listed, a photo is not', async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status)
      VALUES (${`p1258-${run}@example.test`}, 'Synthetic', 'active') RETURNING id::text AS id`;
    user = row!.id;
    const evidence = `e/${user}/${run}`;
    const photo = `u/${user}/${run}`;
    for (const [kind, key] of [
      ['evidence', evidence],
      ['photo', photo],
    ] as const) {
      await owner`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
        VALUES (${user}::uuid, ${kind}::media_kind_t, ${key}, 'image/jpeg', 9, 'quarantine')`;
    }
    const keys = await evidenceKeys(worker);
    expect(keys).toContain(evidence);
    expect(keys).not.toContain(photo);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
