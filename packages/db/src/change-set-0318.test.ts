import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0318_media_lifecycle.sql (P-1054, TRX-830) on a real database: media_assets'
// five new columns and their CHECKs, the four keys, purge_messages() releasing chat media (M3),
// the export leaving out a video that is not sanitised (M9), open_investor_grant() refusing an
// archived or expired file (M10), each replaced function keeping its definer, search_path and
// grants, and a second run changing nothing. Every case runs as the owner in a transaction rolled
// back at its end.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const run = randomUUID().slice(0, 8);
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0318_media_lifecycle.sql'),
  'utf8',
);
const KEYS = [
  'media.face_no_match_purge_days',
  'media.moderation_purge_days',
  'media.process.max_attempts',
  'media.process.retry_minutes',
];

type Tx = postgres.TransactionSql;
class Rollback extends Error {}

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};
/** The SQLSTATE a write ends with, or `ok`. */
const attempt = async (body: (tx: Tx) => Promise<unknown>) => {
  try {
    await rolledBack(body);
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'error';
  }
};

let n = 0;
const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    VALUES (${`p1054-${run}-${n}@example.invalid`}, 'P', 'active', 10) RETURNING id::text AS id`;
  return row!.id;
};
const asset = async (tx: Tx, user: string, kind = 'chat_image') => {
  // A chat image: no face or moderation CHECK holds an active one back.
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
    VALUES (${user}::uuid, ${kind}::media_kind_t, ${`u/${user}/${randomUUID()}`}, 'image/jpeg', 10,
            'active')
    RETURNING id::text AS id`;
  return row!.id;
};
/** A conversation between two new members; closed `closedDaysAgo` days ago, or open. */
const thread = async (tx: Tx, closedDaysAgo: number | null) => {
  const [x, y] = [await member(tx), await member(tx)];
  const [a, b] = x < y ? [x, y] : [y, x];
  const [c] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
    VALUES ('direct_spec', ${a}, ${b}, ${closedDaysAgo === null ? 'open' : 'closed'},
            ${closedDaysAgo === null ? null : new Date(Date.now() - closedDaysAgo * 86_400_000)}::timestamptz,
            ${closedDaysAgo === null ? null : 'declined'})
    RETURNING id::text AS id`;
  return { id: c!.id, a, b };
};
/** An image message carrying `media`; deleted `deletedDaysAgo` days ago if given. */
const attach = async (
  tx: Tx,
  conversation: { id: string; a: string },
  media: string,
  deletedDaysAgo: number | null = null,
) => {
  const [m] = await tx<{ id: string }[]>`
    INSERT INTO messages (conversation_id, sender_id, kind, created_at, deleted_at)
    VALUES (${conversation.id}::uuid, ${conversation.a}::uuid, 'image', now() - interval '100 days',
            ${deletedDaysAgo === null ? null : new Date(Date.now() - deletedDaysAgo * 86_400_000)}::timestamptz)
    RETURNING id::text AS id`;
  // The message's own key, read back in SQL: a JS Date would drop created_at's microseconds.
  await tx`
    INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
    SELECT conversation_id, id, created_at, ${media}::uuid
      FROM messages WHERE conversation_id = ${conversation.id}::uuid AND id = ${m!.id}::uuid`;
  return m!.id;
};
const released = async (tx: Tx, ids: Record<string, string>) => {
  const rows = await tx<{ id: string; reason: string | null; due: boolean | null }[]>`
    SELECT id::text AS id, purge_reason AS reason, purge_after <= now() AS due
      FROM media_assets WHERE id = ANY(${Object.values(ids)}::uuid[])`;
  const byId = new Map(rows.map((row) => [row.id, { reason: row.reason, due: row.due }]));
  return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, byId.get(id)]));
};

const library = async (tx: Tx, over: { kind: string; renditions?: unknown[]; mime?: string }) => {
  const id = randomUUID();
  await tx`
    INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, licence, licence_ref, status,
                               processed_at, renditions)
    VALUES (${id}::uuid, ${`cms/${id}/f`}, ${over.kind}, ${over.mime ?? 'video/mp4'}, 1, 'owned',
            'LOG-1', 'ready', now(), ${JSON.stringify(over.renditions ?? [])}::text::jsonb)`;
  return id;
};
const sha = (text: string) => createHash('sha256').update(text).digest();

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0318 · the media lifecycle (P-1054)', () => {
  test('the five columns: defaults for a new asset; purge_reason names six reasons and needs a date; process_error a short code', async () => {
    const fresh = await rolledBack(async (tx) => {
      const id = await asset(tx, await member(tx));
      const [row] = await tx<Record<string, unknown>[]>`
        SELECT raw_deleted_at, purge_reason, process_attempts, next_process_at, process_error
          FROM media_assets WHERE id = ${id}::uuid`;
      return row;
    });
    expect(fresh).toEqual({
      raw_deleted_at: null,
      purge_reason: null,
      process_attempts: 0,
      next_process_at: null,
      process_error: null,
    });
    const set = (sql: string) =>
      attempt(async (tx) => {
        const id = await asset(tx, await member(tx));
        await tx.unsafe(`UPDATE media_assets SET ${sql} WHERE id = '${id}'`);
      });
    for (const reason of [
      'pipeline_rejected',
      'moderation_rejected',
      'moderation_hidden',
      'face_no_match',
      'chat_released',
      'pipeline_failed',
    ]) {
      expect(await set(`purge_reason = '${reason}', purge_after = now()`)).toBe('ok');
    }
    expect(await set(`purge_reason = 'because', purge_after = now()`)).toBe('23514');
    expect(await set(`purge_reason = 'pipeline_failed'`)).toBe('23514');
    expect(await set(`process_attempts = -1`)).toBe('23514');
    expect(await set(`process_attempts = 3, next_process_at = now()`)).toBe('ok');
    expect(await set(`process_error = 'provider_unavailable'`)).toBe('ok');
    expect(await set(`process_error = 'u/abc/secret-name.jpg'`)).toBe('23514');
    expect(await set(`status = 'failed', raw_deleted_at = now()`)).toBe('ok');
  });

  test('the four keys: server-only, bounded, group presence; the purge periods are the owner and counsel to confirm', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max,
             group_key, description
        FROM remote_config WHERE key IN ${owner(KEYS)} ORDER BY key`;
    expect(rows.map(({ description: _d, ...row }) => row)).toEqual([
      {
        key: 'media.face_no_match_purge_days',
        value: 30,
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 365,
        group_key: 'presence',
      },
      {
        key: 'media.moderation_purge_days',
        value: 180,
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 730,
        group_key: 'presence',
      },
      {
        key: 'media.process.max_attempts',
        value: 3,
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 10,
        group_key: 'presence',
      },
      {
        key: 'media.process.retry_minutes',
        value: 5,
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 1440,
        group_key: 'presence',
      },
    ]);
    for (const row of rows.slice(0, 2)) {
      expect(String(row.description)).toContain('set by the owner and counsel; to be confirmed');
    }
  });

  test('purge_messages releases attached chat media, keeps shared and held', async () => {
    const seen = await rolledBack(async (tx) => {
      await tx`UPDATE remote_config SET value = '30'::jsonb
                WHERE key IN ('chat.closed_purge_days', 'chat.deleted_erase_days')`;
      const closed = await thread(tx, 40);
      const open = await thread(tx, null);
      const heldThread = await thread(tx, 40);
      const ids = {
        // Only on a message of a conversation closed long enough ago.
        purged: await asset(tx, closed.a),
        // Also on a message of a conversation still open.
        shared: await asset(tx, closed.a),
        // On a message the purge keeps: a legal hold on its conversation.
        held: await asset(tx, heldThread.a),
        // On a message deleted long enough ago (pass b), with no body.
        deleted: await asset(tx, open.a),
        // On a message deleted only yesterday.
        recent: await asset(tx, open.a),
      };
      await attach(tx, closed, ids.purged);
      await attach(tx, closed, ids.shared);
      await attach(tx, open, ids.shared);
      await attach(tx, heldThread, ids.held);
      await attach(tx, open, ids.deleted, 40);
      await attach(tx, open, ids.recent, 1);
      const [admin] = await tx<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name)
        VALUES (${`p1054-admin-${run}@example.invalid`}, 'Hold Admin', 'Holder')
        RETURNING id::text AS id`;
      await tx`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('conversation', ${heldThread.id}::uuid, 'Synthetic hold', ${admin!.id}::uuid,
                now() + interval '30 days', 'live')`;
      const [result] = await tx<Record<string, number>[]>`SELECT * FROM purge_messages(10000)`;
      const after = await released(tx, ids);
      const [messages] = await tx<{ closed: number; deleted: number }[]>`
        SELECT (SELECT count(*) FROM messages WHERE conversation_id = ${closed.id}::uuid)::int AS closed,
               (SELECT count(*) FROM messages WHERE conversation_id = ${open.id}::uuid)::int AS deleted`;
      // A second batch releases nothing more and keeps the result's shape.
      const [again] = await tx<Record<string, number>[]>`SELECT * FROM purge_messages(10000)`;
      return { after, messages, columns: Object.keys(result!).sort(), again: again!.o_deleted };
    });
    expect(seen.after).toEqual({
      purged: { reason: 'chat_released', due: true },
      shared: { reason: null, due: null },
      held: { reason: null, due: null },
      deleted: { reason: 'chat_released', due: true },
      recent: { reason: null, due: null },
    });
    // The closed conversation's messages went (their attachment rows with them); the open one's
    // stay, the deleted one's media released for the media purge.
    expect(seen.messages).toEqual({ closed: 0, deleted: 3 });
    expect(seen.columns).toEqual([
      'o_client_ids',
      'o_deleted',
      'o_erased',
      'o_failures',
      'o_held',
      // Added by 0340 (P-1154): the deleted messages whose media pass b checked.
      'o_media_checked',
      'o_off',
    ]);
    expect(seen.again).toBe(0);
  });

  test('the export leaves out a video not sanitised; a sanitised video and a document stay', async () => {
    const seen = await rolledBack(async (tx) => {
      const ids = {
        rawVideo: await library(tx, { kind: 'video' }),
        cleanVideo: await library(tx, {
          kind: 'video',
          renditions: [{ key: 'cms/x/720.mp4', mime: 'video/mp4', bytes: 1 }],
        }),
        document: await library(tx, { kind: 'document', mime: 'application/pdf' }),
      };
      const og = async (id: string) => {
        const [row] = await tx<{ data: Record<string, unknown> }[]>`
          SELECT content_drop_unusable_media('site_pages',
                   jsonb_build_object('og_image_id', ${id}::text)) AS data`;
        return row!.data.og_image_id ?? null;
      };
      const kept = {
        rawVideo: await og(ids.rawVideo),
        cleanVideo: await og(ids.cleanVideo),
        document: await og(ids.document),
      };
      await tx.unsafe('SAVEPOINT s');
      await tx.unsafe('SET LOCAL ROLE app_api');
      const rows = await tx<{ entity_id: string }[]>`
        SELECT entity_id FROM content_live_export('en') WHERE entity_type = 'media_library'`;
      await tx.unsafe('RESET ROLE');
      const listed = new Set(rows.map((r) => r.entity_id));
      return {
        listed: Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, listed.has(id)])),
        kept: Object.fromEntries(Object.entries(kept).map(([k, v]) => [k, v !== null])),
      };
    });
    expect(seen).toEqual({
      listed: { rawVideo: false, cleanVideo: true, document: true },
      kept: { rawVideo: false, cleanVideo: true, document: true },
    });
  });

  test('open_investor_grant: an archived or expired file answers expired; a current one opens', async () => {
    const seen = await rolledBack(async (tx) => {
      const [admin] = await tx<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`p1054-ir-${run}@example.com`}, 'Test IR', 'IR', 'active', 'not-a-real-hash')
        RETURNING id::text AS id`;
      const out: Record<string, string> = {};
      for (const state of ['current', 'archived', 'expired'] as const) {
        await tx`SET LOCAL session_replication_role = replica`;
        const [file] = await tx<{ id: string }[]>`
          INSERT INTO media_library (storage_key, kind, mime_type, bytes, licence, licence_ref, status,
                                     archived_at, expires_at)
          VALUES (${`cms/${randomUUID()}/deck.pdf`}, 'document', 'application/pdf', 1024, 'owned',
                  'test', 'ready',
                  ${state === 'archived' ? new Date().toISOString() : null}::timestamptz,
                  ${state === 'expired' ? new Date(Date.now() - 60_000).toISOString() : null}::timestamptz)
          RETURNING id::text AS id`;
        const [doc] = await tx<{ id: string }[]>`
          INSERT INTO investor_documents (title, kind, visibility, file_id, status, published_at, slug)
          VALUES ('Synthetic deck', 'deck', 'gated', ${file!.id}::uuid, 'published', now(),
                  ${`deck-${randomUUID().slice(0, 8)}`})
          RETURNING id::text AS id`;
        await tx`SET LOCAL session_replication_role = DEFAULT`;
        const token = randomBytes(32).toString('base64url');
        await tx`
          INSERT INTO investor_document_grants
            (document_id, recipient_email_hash, approved_by, link_expires_at, token_hash)
          VALUES (${doc!.id}::uuid, ${sha('fund@example.test')}, ${admin!.id}::uuid,
                  now() + interval '7 days', ${sha(token)})`;
        const [row] = await tx<{ outcome: string }[]>`
          SELECT outcome FROM open_investor_grant(${sha(token)})`;
        out[state] = row!.outcome;
      }
      return out;
    });
    expect(seen).toEqual({ current: 'opened', archived: 'expired', expired: 'expired' });
  });

  test('each replaced function keeps its definer, pinned search_path and grants', async () => {
    const functions = {
      'purge_messages(int)': ['app_worker'],
      'content_live_export(text)': ['app_api'],
      'open_investor_grant(sha256_hash)': ['app_api'],
    };
    const roles = ['app_worker', 'app_api', 'app_admin_api', 'app_readonly', 'public'];
    for (const [signature, allowed] of Object.entries(functions)) {
      const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
        SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
         WHERE oid = ${signature}::regprocedure`;
      expect({ signature, ...fn! }).toEqual({
        signature,
        definer: true,
        config: ['search_path=public, pg_temp'],
      });
      const rows = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${signature}, 'EXECUTE') AS ok
          FROM unnest(${roles}::text[]) AS r`;
      expect({
        signature,
        executes: rows.filter((row) => row.ok).map((row) => row.role),
      }).toEqual({ signature, executes: allowed });
    }
    // The helper the export calls as its owner stays without a grant.
    const [helper] = await owner<{ ok: boolean }[]>`
      SELECT has_function_privilege('public', 'content_drop_unusable_media(text, jsonb)', 'EXECUTE') AS ok`;
    expect(helper!.ok).toBe(false);
  });

  test('a second run changes nothing: no key row is rewritten, the columns and CHECKs stay', async () => {
    const shape = (tx: postgres.Sql | Tx) =>
      tx<{ name: string }[]>`
        SELECT conname AS name FROM pg_constraint
         WHERE conrelid = 'media_assets'::regclass AND conname LIKE 'ck_media_assets_%'
         ORDER BY conname`.then((rows) => rows.map((row) => row.name));
    const before = {
      keys: [
        ...(await owner`SELECT * FROM remote_config WHERE key IN ${owner(KEYS)} ORDER BY key`),
      ],
      checks: await shape(owner),
    };
    const again = await rolledBack(async (tx) => {
      // 0340 (P-1154) added a result column to purge_messages(); CREATE OR REPLACE cannot change a
      // result type, so the later function is dropped first (the transaction is rolled back).
      await tx.unsafe('DROP FUNCTION IF EXISTS purge_messages(int)');
      await tx.unsafe(MIGRATION);
      return {
        keys: [...(await tx`SELECT * FROM remote_config WHERE key IN ${tx(KEYS)} ORDER BY key`)],
        rewritten: [
          ...(await tx<{ key: string }[]>`
            SELECT key FROM remote_config
             WHERE key IN ${tx(KEYS)} AND xmin::text = (pg_current_xact_id()::text::bigint % 4294967296)::text`),
        ],
        checks: await shape(tx),
      };
    });
    expect(before.keys).toHaveLength(4);
    expect(before.checks).toEqual([
      'ck_media_assets_process_attempts',
      'ck_media_assets_process_error',
      'ck_media_assets_purge_reason',
      'ck_media_assets_purge_reason_date',
      'ck_media_assets_upgrade_plan',
    ]);
    expect(again).toEqual({ keys: before.keys, rewritten: [], checks: before.checks });
  });
});
