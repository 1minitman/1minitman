import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { MEMBER_OBJECT_KEY_PREFIXES } from './member-object-keys';
import { databaseReady } from './test-env';

// Proves migration 0376_member_objects_pending.sql and its roles.sql line (P-1406, TRX-1181;
// coordinator, 1 Jan 2027): member_objects_pending(uuid) answers the count of a member's objects
// still listed in media_object_deletions (keys u/<user>/ and e/<user>/), an integer and never a
// key; a security definer with a pinned search_path that the admin API alone may execute. Every
// write runs in an owner transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('0376 · member_objects_pending', () => {
  test('a definer with a pinned search_path, returning an integer; EXECUTE for the admin API only', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null; returns: string }[]>`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             pg_get_function_result(p.oid) AS returns
        FROM pg_proc p WHERE p.oid = 'member_objects_pending(uuid)'::regprocedure`;
    // PUBLIC has no EXECUTE (the migration revokes it).
    const [publicRuns] = await owner<{ runs: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                      WHERE p.oid = 'member_objects_pending(uuid)'::regprocedure
                        AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS runs`;
    expect(publicRuns!.runs).toBe(false);
    expect(fn).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      returns: 'integer',
    });
    const grants = await owner`
      SELECT r AS role,
             has_function_privilege(r, 'member_objects_pending(uuid)', 'EXECUTE') AS runs
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) r ORDER BY r`;
    expect([...grants]).toEqual([
      { role: 'app_admin_api', runs: true },
      { role: 'app_api', runs: false },
      { role: 'app_worker', runs: false },
    ]);
  });

  test('counts the member’s u/ and e/ keys only, the same prefixes as the code; as the admin API', async () => {
    expect([...MEMBER_OBJECT_KEY_PREFIXES]).toEqual(['u/', 'e/']);
    const member = randomUUID();
    const other = randomUUID();
    const run = randomUUID();
    try {
      await owner.begin(async (tx) => {
        const rows = [
          ['quarantine', `u/${member}/${run}/a`],
          ['variants', `u/${member}/${run}/a/card.avif`],
          ['evidence_originals', `e/${member}/${run}/b`],
          // Not the member's: another member, a key glued to the id, the CMS, a website upload.
          ['quarantine', `u/${other}/${run}/c`],
          ['quarantine', `u/${member}x/${run}/d`],
          ['quarantine', `cms/${run}/${member}/e`],
          ['quarantine', `web/${run}/u/${member}/f`],
        ];
        for (const [bucket, key] of rows) {
          await tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
                   VALUES (${bucket!}, ${key!}, 'media_purge')`;
        }
        await tx`SET LOCAL ROLE app_admin_api`;
        const [count] = await tx<{ mine: number; theirs: number; nobody: number }[]>`
          SELECT member_objects_pending(${member}::uuid) AS mine,
                 member_objects_pending(${other}::uuid) AS theirs,
                 member_objects_pending(${randomUUID()}::uuid) AS nobody`;
        expect(count).toEqual({ mine: 3, theirs: 1, nobody: 0 });
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });
});
