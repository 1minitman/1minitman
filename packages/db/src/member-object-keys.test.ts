import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import {
  isMemberObjectKeySql,
  MEMBER_OBJECT_KEY_PREFIXES,
  memberObjectKeyPrefixes,
  pendingMemberObjectsSql,
} from './member-object-keys';
import { databaseReady } from './test-env';

// Pins the key shape of a member's media (P-1406, TRX-1181; coordinator, 1 Jan 2027): an erasure
// counts a member's objects still waiting in media_object_deletions by key prefix, so every writer
// of a member media key must stay under MEMBER_OBJECT_KEY_PREFIXES + `<user>/`. The member API is
// the only writer of media_assets.storage_key (its insert policy, 0311); for every media kind the
// policy allows exactly one of the prefixes and nothing else. (The worker's rendition keys are
// pinned in apps/worker/src/jobs/media-process.test.ts.) Member statements are rolled back; the
// synthetic members and listed rows are removed afterwards.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);

type Tx = postgres.TransactionSql;
class Rollback extends Error {}

const members: string[] = [];
const run = randomUUID();

beforeAll(async () => {
  if (!ready) return;
  for (let i = 0; i < 2; i += 1) {
    const [row] = await worker<{ id: string }[]>`
      INSERT INTO users (email, first_name, role, status)
      VALUES (${`p1406-${run}-${i}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
    members.push(row!.id);
  }
});

afterAll(async () => {
  if (ready) {
    await worker`DELETE FROM media_object_deletions WHERE storage_key LIKE ${`%/${run}/%`}`;
    if (members.length > 0) await worker`DELETE FROM users WHERE id = ANY (${members}::uuid[])`;
  }
  await Promise.all([api.end(), worker.end()]);
});

/** One insert as `member`, in a savepoint: 'ok' or the SQLSTATE it failed with. */
const asMember = async (member: string, run: (tx: Tx) => PromiseLike<unknown>): Promise<string> => {
  let outcome = 'ok';
  await api
    .begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${member}, true)`;
      try {
        await tx.savepoint(async (inner) => {
          await run(inner);
        });
      } catch (error) {
        outcome = (error as { code?: string }).code ?? String(error);
      }
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return outcome;
};

/** An upload of `kind` by `member`, keyed `<prefix><owner>/<id>`. */
const upload = (member: string, kind: string, prefix: string, owner = member) => {
  const id = randomUUID();
  return asMember(
    member,
    (tx) => tx`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes)
      VALUES (${id}, ${member}, ${kind}::media_kind_t, ${`${prefix}${owner}/${id}`},
              'image/jpeg', 10)`,
  );
};

describe.skipIf(!ready)('member object keys (P-1406)', () => {
  test('for every media kind, the member API may write exactly one of the prefixes, under its own id, and nothing else', async () => {
    const kinds = (
      await worker<{ kind: string }[]>`
        SELECT unnest(enum_range(NULL::media_kind_t))::text AS kind`
    ).map((row) => row.kind);
    expect(kinds.length).toBeGreaterThan(0);
    const [member, other] = members as [string, string];
    for (const kind of kinds) {
      const allowed: string[] = [];
      for (const prefix of MEMBER_OBJECT_KEY_PREFIXES) {
        if ((await upload(member, kind, prefix)) === 'ok') allowed.push(prefix);
      }
      // Exactly one prefix per kind: `e/` for evidence, `u/` for the rest.
      expect({ kind, allowed }).toEqual({ kind, allowed: [kind === 'evidence' ? 'e/' : 'u/'] });
      // Controls: another prefix, and another member's folder, are refused.
      expect({ kind, other: await upload(member, kind, 'x/') }).toEqual({ kind, other: '42501' });
      expect({ kind, foreign: await upload(member, kind, allowed[0]!, other) }).toEqual({
        kind,
        foreign: '42501',
      });
    }
  });

  test('the pending count takes a member’s u/ and e/ keys, and no other member’s or the CMS’s', async () => {
    const [member, other] = members as [string, string];
    expect(memberObjectKeyPrefixes(member)).toEqual([`u/${member}/`, `e/${member}/`]);
    const keys = [
      { bucket: 'quarantine', key: `u/${member}/${run}/a` },
      { bucket: 'variants', key: `u/${member}/${run}/a/card.avif` },
      { bucket: 'evidence_originals', key: `e/${member}/${run}/b` },
      // Not the member's: another member, the CMS library, a website upload.
      { bucket: 'quarantine', key: `u/${other}/${run}/c` },
      { bucket: 'quarantine', key: `cms/${run}/${member}/d` },
      { bucket: 'quarantine', key: `web/${run}/u/${member}/e` },
    ];
    for (const { bucket, key } of keys) {
      await worker`INSERT INTO media_object_deletions (bucket, storage_key, source)
                   VALUES (${bucket}, ${key}, 'media_purge')`;
    }
    const database: Database = createDatabase({
      url: urls.worker ?? '',
      surface: 'worker',
      appEnv: 'local',
    });
    try {
      const [row] = (await database.db.execute(sql`
        SELECT ${pendingMemberObjectsSql(sql`${member}::uuid`)} AS mine,
               ${pendingMemberObjectsSql(sql`${other}::uuid`)} AS theirs,
               ${isMemberObjectKeySql(sql`${`u/${member}/x`}::text`, sql`${member}::uuid`)} AS u,
               ${isMemberObjectKeySql(sql`${`e/${member}/x`}::text`, sql`${member}::uuid`)} AS e,
               ${isMemberObjectKeySql(sql`${`u/${member}x`}::text`, sql`${member}::uuid`)} AS glued`)) as unknown as {
        mine: number;
        theirs: number;
        u: boolean;
        e: boolean;
        glued: boolean;
      }[];
      expect(row).toEqual({ mine: 3, theirs: 1, u: true, e: true, glued: false });
    } finally {
      await database.close();
    }
  });
});
