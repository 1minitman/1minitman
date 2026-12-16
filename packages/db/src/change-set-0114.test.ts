import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0114_evidence_unattached_purge.sql (P-0505, TRX-294; GAP-MOD04-28): the key
// and the job row it seeds, what claim_unattached_evidence() takes and finish_evidence_purge()
// deletes, that every reference to media_assets keeps an asset, and that only app_worker may call
// the two functions. Every case runs as the owner in a transaction rolled back at its end, and
// each claim is narrowed to the case's own assets (`p_only`), since the suites share a database.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

/**
 * Every foreign key to media_assets on this schema, as `table.column`, and the purge's check for
 * each (migration 0114's evidence_purge_unreferenced()). The census test below compares this list
 * with pg_constraint: a new reference fails it until the purge checks it too.
 */
export const EVIDENCE_PURGE_REFERENCES = [
  'age_verification_requests.media_id',
  'appeal_evidence.media_id',
  'groups.avatar_media_id',
  'intro_messages.media_id',
  'message_attachments.media_id',
  'profile_media.media_id',
  'profile_media_removed_hides.media_id',
  'prompt_answers.media_id',
  'report_evidence.media_id',
] as const;

class Rollback extends Error {}
const run = crypto.randomUUID().slice(0, 8);
let n = 0;
type Tx = postgres.TransactionSql;

const inRollback = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let out: T | undefined;
  try {
    await owner.begin(async (tx) => {
      out = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out as T;
};

const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, last_name, status, onboarding_step)
    VALUES (${`evp-${run}-${n}@example.invalid`}, 'Synthetic', 'Member', 'active', 10)
    RETURNING id::text AS id`;
  return row!.id;
};

/** An evidence asset of `user`, created `daysAgo` days ago, in `status`. */
const evidence = async (tx: Tx, user: string, daysAgo = 10, status = 'active') => {
  const [row] = await tx<{ id: string; key: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, created_at)
    VALUES (${user}::uuid, 'evidence', ${`test/p0505/${crypto.randomUUID()}`}, 'image/jpeg', 100,
            ${status}::media_status_t, now() - make_interval(days => ${daysAgo}))
    RETURNING id::text AS id, storage_key AS key`;
  return row!;
};

type Claim = { o_id: string; o_storage_key: string };
const before = (tx: Tx, days = 7) => tx`SELECT now() - make_interval(days => ${days}) AS at`;
const claim = async (tx: Tx, ids: string[], batch = 100) => {
  const [cut] = await before(tx);
  return [
    ...(await tx<Claim[]>`
      SELECT * FROM claim_unattached_evidence(${cut!.at}::timestamptz, ${batch}::int,
                                              ${tx.array(ids)}::uuid[])`),
  ];
};
const finish = async (tx: Tx, ids: string[]) => {
  const [cut] = await before(tx);
  const [row] = await tx<{ n: number }[]>`
    SELECT finish_evidence_purge(${tx.array(ids)}::uuid[], ${cut!.at}::timestamptz) AS n`;
  return row!.n;
};
const exists = async (tx: Tx, id: string) =>
  (await tx`SELECT 1 FROM media_assets WHERE id = ${id}::uuid`).length === 1;

/** One way to reference the asset, per entry of EVIDENCE_PURGE_REFERENCES, plus a report about it. */
const REFERENCE: Record<string, (tx: Tx, user: string, media: string) => Promise<unknown>> = {
  'age_verification_requests.media_id': (tx, user, media) =>
    tx`INSERT INTO age_verification_requests (user_id, media_id, submitted_at)
       VALUES (${user}::uuid, ${media}::uuid, now())`,
  'appeal_evidence.media_id': async (tx, user, media) => {
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code)
      VALUES (${user}::uuid, 'restricted', 'moderator', 'harass') RETURNING id::text AS id`;
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO appeals (user_id, restriction_id, text)
      VALUES (${user}::uuid, ${r!.id}::uuid, 'My side') RETURNING id::text AS id`;
    return tx`INSERT INTO appeal_evidence (appeal_id, media_id) VALUES (${a!.id}::uuid, ${media}::uuid)`;
  },
  'groups.avatar_media_id': (tx, user, media) =>
    tx`INSERT INTO groups (owner_id, name, avatar_media_id, guidelines_accepted_at)
       VALUES (${user}::uuid, 'Evidence test', ${media}::uuid, now())`,
  'intro_messages.media_id': async (tx, user, media) => {
    const other = await member(tx);
    const [a, b] = user < other ? [user, other] : [other, user];
    const [m] = await tx<{ id: string }[]>`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${a}::uuid, ${b}::uuid, 'match', now() + interval '1 day') RETURNING id::text AS id`;
    const [s] = await tx<{ id: string }[]>`
      INSERT INTO intro_sessions (match_id, user_a, user_b, expires_at)
      VALUES (${m!.id}::uuid, ${a}::uuid, ${b}::uuid, now() + interval '1 day')
      RETURNING id::text AS id`;
    return tx`INSERT INTO intro_messages (intro_session_id, sender_id, kind, media_id, duration_ms)
              VALUES (${s!.id}::uuid, ${user}::uuid, 'voice', ${media}::uuid, 1000)`;
  },
  'message_attachments.media_id': async (tx, user, media) => {
    const other = await member(tx);
    const [a, b] = user < other ? [user, other] : [other, user];
    const [c] = await tx<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${a}::uuid, ${b}::uuid)
      RETURNING id::text AS id`;
    const [msg] = await tx<{ id: string }[]>`
      INSERT INTO messages (conversation_id, sender_id, kind)
      VALUES (${c!.id}::uuid, ${user}::uuid, 'image') RETURNING id::text AS id`;
    return tx`INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
              SELECT conversation_id, id, created_at, ${media}::uuid FROM messages
               WHERE id = ${msg!.id}::uuid`;
  },
  'profile_media.media_id': (tx, user, media) =>
    tx`INSERT INTO profile_media (user_id, media_id, kind, position)
       VALUES (${user}::uuid, ${media}::uuid, 'photo', 1)`,
  'profile_media_removed_hides.media_id': (tx, user, media) =>
    tx`INSERT INTO profile_media_removed_hides (media_id, user_id, hidden_reason)
       VALUES (${media}::uuid, ${user}::uuid, 'plan_lapsed')`,
  'prompt_answers.media_id': async (tx, user, media) => {
    const [p] = await tx<{ id: number }[]>`SELECT id FROM prompts ORDER BY id LIMIT 1`;
    return tx`INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms)
              VALUES (${user}::uuid, ${p!.id}, 1, 'voice', ${media}::uuid, 1000)`;
  },
  'report_evidence.media_id': async (tx, user, media) => {
    const other = await member(tx);
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                           severity, sla_due_at)
      VALUES (${user}::uuid, ${other}::uuid, 'user', 'chat_actions', 'harass', 3,
              now() + interval '1 hour') RETURNING id::text AS id`;
    return tx`INSERT INTO report_evidence (report_id, kind, media_id)
              VALUES (${r!.id}::uuid, 'screenshot', ${media}::uuid)`;
  },
};

describe.skipIf(!ready)('migration 0114: the unattached-evidence purge', () => {
  test('the key is seeded 7 (the owner decision), with its bounds; the job row is daily and never run on demand', async () => {
    const [key] = await owner<
      { value: unknown; type: string; public: boolean; min: string; max: string; unit: string }[]
    >`
      SELECT value, value_type AS type, is_public AS public, min_value::text AS min,
             max_value::text AS max, unit
        FROM remote_config WHERE key = 'media.evidence_unattached_days'`;
    expect(key).toMatchObject({
      value: 7,
      type: 'int',
      public: false,
      min: '1',
      max: '3650',
      unit: 'days',
    });
    const [job] = await owner<{ runNow: boolean; destructive: boolean; cron: string }[]>`
      SELECT run_now_allowed AS "runNow", is_destructive AS destructive, cron
        FROM worker_jobs WHERE name = 'media.evidence_purge'`;
    expect(job).toEqual({ runNow: false, destructive: true, cron: '10 4 * * *' });
  });

  test('the census: every foreign key to media_assets is in the purge list, and no other', async () => {
    const rows = await owner<{ ref: string }[]>`
      SELECT c.conrelid::regclass::text || '.' || a.attname AS ref
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
       WHERE c.contype = 'f' AND c.confrelid = 'media_assets'::regclass
       ORDER BY 1`;
    expect(rows.map((r) => r.ref).sort()).toEqual([...EVIDENCE_PURGE_REFERENCES].sort());
    // Each listed reference appears in the function the purge uses.
    const [fn] = await owner<{ src: string }[]>`
      SELECT prosrc AS src FROM pg_proc WHERE proname = 'evidence_purge_unreferenced'`;
    for (const ref of EVIDENCE_PURGE_REFERENCES) {
      const [table, column] = ref.split('.') as [string, string];
      expect(fn!.src).toMatch(new RegExp(`FROM ${table} \\w+ WHERE \\w+\\.${column} = p_media`));
    }
  });

  test('an old, unreferenced evidence asset is claimed and deleted; a young one is not', async () => {
    const seen = await inRollback(async (tx) => {
      const user = await member(tx);
      const old = await evidence(tx, user, 10);
      const young = await evidence(tx, user, 2);
      const claimed = await claim(tx, [old.id, young.id]);
      const deleted = await finish(
        tx,
        claimed.map((c) => c.o_id),
      );
      return {
        claimed,
        deleted,
        old: await exists(tx, old.id),
        young: await exists(tx, young.id),
        key: old.key,
        oldId: old.id,
      };
    });
    expect(seen.claimed).toEqual([{ o_id: seen.oldId, o_storage_key: seen.key }]);
    expect(seen).toMatchObject({ deleted: 1, old: false, young: true });
  });

  test('every state is taken past the age, abandoned quarantine and processing included; other kinds are not', async () => {
    const seen = await inRollback(async (tx) => {
      const user = await member(tx);
      const ids: Record<string, string> = {};
      for (const status of [
        'active',
        'hidden',
        'rejected',
        'deleted',
        'quarantine',
        'processing',
      ]) {
        ids[status] = (await evidence(tx, user, 10, status)).id;
      }
      const [photo] = await tx<{ id: string }[]>`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, created_at)
        VALUES (${user}::uuid, 'chat_image', ${`test/p0505/${crypto.randomUUID()}`}, 'image/jpeg', 100,
                'active', now() - interval '10 days') RETURNING id::text AS id`;
      const claimed = await claim(tx, [...Object.values(ids), photo!.id]);
      const taken = new Set(claimed.map((c) => c.o_id));
      return Object.fromEntries(
        [...Object.entries(ids), ['photo', photo!.id] as const].map(([k, id]) => [
          k,
          taken.has(id!),
        ]),
      );
    });
    expect(seen).toEqual({
      active: true,
      hidden: true,
      rejected: true,
      deleted: true,
      quarantine: true,
      processing: true,
      photo: false,
    });
  });

  test('a stuck quarantine or processing upload inside the age is kept', async () => {
    const seen = await inRollback(async (tx) => {
      const user = await member(tx);
      const q = await evidence(tx, user, 2, 'quarantine');
      const p = await evidence(tx, user, 2, 'processing');
      return claim(tx, [q.id, p.id]);
    });
    expect(seen).toEqual([]);
  });

  for (const ref of EVIDENCE_PURGE_REFERENCES) {
    test(`a reference from ${ref} keeps the asset`, async () => {
      const seen = await inRollback(async (tx) => {
        const user = await member(tx);
        const asset = await evidence(tx, user, 10);
        await REFERENCE[ref]!(tx, user, asset.id);
        return claim(tx, [asset.id]);
      });
      expect(seen).toEqual([]);
    });
  }

  test('a report about the asset, and a live legal hold on its member, keep it', async () => {
    const seen = await inRollback(async (tx) => {
      const user = await member(tx);
      const other = await member(tx);
      const reported = await evidence(tx, user, 10);
      await tx`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context,
                             reason_key, severity, sla_due_at)
        VALUES (${other}::uuid, ${user}::uuid, 'media', ${reported.id}::uuid, 'chat_actions',
                'harass', 3, now() + interval '1 hour')`;
      const heldUser = await member(tx);
      const held = await evidence(tx, heldUser, 10);
      const [admin] = await tx<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name)
        VALUES (${`evp-admin-${run}-${n}@example.invalid`}, 'Purge Admin', 'Purger')
        RETURNING id::text AS id`;
      await tx`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${heldUser}::uuid, 'Synthetic hold', ${admin!.id}::uuid,
                now() + interval '30 days', 'live')`;
      return claim(tx, [reported.id, held.id]);
    });
    expect(seen).toEqual([]);
  });

  test('finish, as app_worker, never deletes another kind: an old unreferenced chat image stays', async () => {
    const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
    let user = '';
    try {
      const [image] = await owner.begin(async (tx) => {
        user = await member(tx);
        return tx<{ id: string }[]>`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, created_at)
          VALUES (${user}::uuid, 'chat_image', ${`test/p0505/${crypto.randomUUID()}`}, 'image/jpeg',
                  100, 'active', now() - interval '40 days')
          RETURNING id::text AS id`;
      });
      const [done] = await worker<{ n: number }[]>`
        SELECT finish_evidence_purge(${`{${image!.id}}`}::uuid[],
                                     now() - interval '7 days') AS n`;
      const [row] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM media_assets WHERE id = ${image!.id}::uuid`;
      expect({ deleted: done!.n, kept: row!.n }).toEqual({ deleted: 0, kept: 1 });
    } finally {
      if (user) await owner`DELETE FROM users WHERE id = ${user}::uuid`;
      await worker.end();
    }
  });

  test('finish checks again: a reference added after the claim keeps the row', async () => {
    const seen = await inRollback(async (tx) => {
      const user = await member(tx);
      const asset = await evidence(tx, user, 10);
      const claimed = await claim(tx, [asset.id]);
      await REFERENCE['age_verification_requests.media_id']!(tx, user, asset.id);
      return {
        claimed: claimed.length,
        deleted: await finish(tx, [asset.id]),
        kept: await exists(tx, asset.id),
      };
    });
    expect(seen).toEqual({ claimed: 1, deleted: 0, kept: true });
  });

  test('a batch takes at most its size; the batch and the id list are bounded', async () => {
    const seen = await inRollback(async (tx) => {
      const user = await member(tx);
      const a = await evidence(tx, user, 10);
      const b = await evidence(tx, user, 11);
      return (await claim(tx, [a.id, b.id], 1)).length;
    });
    expect(seen).toBe(1);
    for (const batch of [0, 1001]) {
      await expect(
        owner`SELECT * FROM claim_unattached_evidence(now(), ${batch}::int)`,
      ).rejects.toMatchObject({ code: '22023' });
    }
    await expect(owner`SELECT * FROM claim_unattached_evidence(NULL, 10)`).rejects.toMatchObject({
      code: '22023',
    });
    await expect(owner`SELECT finish_evidence_purge(NULL, now())`).rejects.toMatchObject({
      code: '22023',
    });
    await expect(owner`SELECT finish_evidence_purge('{}'::uuid[], NULL)`).rejects.toMatchObject({
      code: '22023',
    });
  });

  test('a row another transaction holds is skipped (SKIP LOCKED)', async () => {
    const holder = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
    const ids: { user: string; asset: string } = { user: '', asset: '' };
    try {
      await owner.begin(async (tx) => {
        ids.user = await member(tx);
        ids.asset = (await evidence(tx, ids.user, 10)).id;
      });
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const holding = holder.begin(async (tx) => {
        await tx`SELECT 1 FROM media_assets WHERE id = ${ids.asset}::uuid FOR UPDATE`;
        locked();
        await held;
      });
      await isLocked;
      const seen = await inRollback((tx) => claim(tx, [ids.asset]));
      release();
      await holding;
      expect(seen).toEqual([]);
    } finally {
      if (ids.user) await owner`DELETE FROM users WHERE id = ${ids.user}::uuid`;
      await holder.end();
    }
  });

  test('only app_worker may call the two functions; both run as definer with a pinned path', async () => {
    const rows = await owner<
      { name: string; definer: boolean; config: string[] | null; worker: boolean; api: boolean }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api
        FROM pg_proc p
       WHERE p.proname IN ('claim_unattached_evidence', 'finish_evidence_purge')
       ORDER BY 1`;
    expect([...rows]).toEqual([
      {
        name: 'claim_unattached_evidence',
        definer: true,
        config: ['search_path=public, pg_temp'],
        worker: true,
        api: false,
      },
      {
        name: 'finish_evidence_purge',
        definer: true,
        config: ['search_path=public, pg_temp'],
        worker: true,
        api: false,
      },
    ]);
    const acl = await owner<{ name: string; acl: string }[]>`
      SELECT proname AS name, coalesce(proacl::text, '') AS acl FROM pg_proc
       WHERE proname IN ('claim_unattached_evidence', 'finish_evidence_purge',
                         'evidence_purge_unreferenced')`;
    for (const row of acl) {
      // No PUBLIC entry (an ACL item beginning with "=").
      expect(row.acl).not.toMatch(/[{,]=/);
    }
  });
});
