import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import { sql } from 'drizzle-orm';
import type { FaceMatchResult } from '../media/ports';
import type { MediaStorage } from '../media/settings';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  FACE_TEMPLATE_REF_COLUMN,
  placeholderTemplateSource,
  type DuplicateFaceMatch,
  type DuplicateFaceSearch,
  type LivenessTemplateSource,
} from '../verification/liveness-template';
import { AWS_REKOGNITION_VENDOR } from '../verification/aws-face';
import { pollLivenessTemplates } from '../verification/poller';
import { createLivenessTemplate, LIVENESS_TEMPLATE_JOB } from './liveness-template';

// P-0423 (TRX-226) on PostgreSQL and S3: after a passed face check the template is stored sealed,
// duplicates and ban-retained faces are linked (a ban-retained one sends the session to manual
// review), and media accepted before the check is matched again (rule 10 on a mismatch).

describe.skipIf(!databaseTestsReady)('liveness.template on PostgreSQL and S3 (P-0423)', () => {
  let worker: Database;
  const s3 = startLocalS3();
  const run = crypto.randomUUID().slice(0, 8);
  const cipher = createFieldCipher(
    localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
  );
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const storage = (): MediaStorage => ({
    ok: true,
    targets: {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    },
  });

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    // `consent_records` is append-only, so a member with a consent row stays (synthetic, run-tagged).
    await worker.db.execute(sql`
      DELETE FROM users u WHERE u.email LIKE ${`liveness.${run}.%`}
         AND NOT EXISTS (SELECT 1 FROM consent_records c WHERE c.user_id = u.id)`);
    await worker.close();
    await s3.stop();
  });

  let n = 0;
  const newMember = async (status = 'active') => {
    n += 1;
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`liveness.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}::account_status_t, 10, 'NG')
      RETURNING id::text AS id`);
    const id = row!.id;
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${id}::uuid, ${`Liv${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    await worker.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${id}::uuid, 'biometric', 'granted', '1.0', 'B3', now() - interval '1 hour')`);
    return id;
  };
  const passed = async (memberId: string, minutesAgo = 1, vendor = 'test') => {
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status, completed_at)
      VALUES (${memberId}::uuid, ${vendor}, ${crypto.randomUUID()}, 1, 'pass',
              now() - make_interval(mins => ${minutesAgo}::int))
      RETURNING id::text AS id`);
    return row!.id;
  };
  /** An active photo or clip with its review rendition in the variants bucket and a slot. */
  const activeMedia = async (
    memberId: string,
    kind: 'photo' | 'clip',
    position: number,
    main = false,
  ) => {
    const [asset] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, variants)
      VALUES (${memberId}::uuid, ${kind}::media_kind_t, ${`tmp/${run}/${crypto.randomUUID()}`},
              'image/jpeg', 3, 'active', 'not_required', 'approved', '{}'::jsonb)
      RETURNING id::text AS id`);
    const id = asset!.id;
    const key = `u/${memberId}/${id}/review.jpg`;
    s3.seed('media-variants', key, Uint8Array.from([1, 2, 3]), 'image/jpeg');
    await worker.db.execute(sql`
      UPDATE media_assets SET variants = ${JSON.stringify({ review: { key, mime: 'image/jpeg', bytes: 3 } })}::jsonb
       WHERE id = ${id}::uuid`);
    await worker.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${memberId}::uuid, ${id}::uuid, ${kind}::media_kind_t, ${position}, ${main})`);
    return id;
  };
  const source = (fingerprint: Uint8Array | null): LivenessTemplateSource => ({
    name: 'test',
    fetchTemplate: ({ vendorSessionId }) =>
      Promise.resolve({
        templateRef: new TextEncoder().encode(`ref:${vendorSessionId}`),
        dedupeFingerprint: fingerprint,
      }),
  });
  const runJob = (
    sessionId: string,
    options: {
      fingerprint?: Uint8Array | null;
      face?: (assetKind: string) => FaceMatchResult;
      noCipher?: boolean;
      /** P-1467: the duplicate search (AWS only). */
      duplicates?: DuplicateFaceSearch;
      lastAttempt?: boolean;
    } = {},
  ) =>
    createLivenessTemplate({
      settings: () => ({
        cipher: options.noCipher ? null : cipher,
        source: source(options.fingerprint ?? null),
        ...(options.duplicates ? { duplicates: options.duplicates } : {}),
      }),
      storage,
      faceMatcher: () => ({
        compare: ({ kind }) =>
          Promise.resolve({
            result: options.face ? options.face(kind) : 'match',
            score: 0.4,
            faceCount: 1,
          }),
      }),
    }).handle(
      { session_id: sessionId },
      {
        database: worker,
        logger: recordingLogger(),
        ...(options.lastAttempt === undefined ? {} : { lastAttempt: options.lastAttempt }),
      },
    );
  const template = async (memberId: string) => {
    const [row] = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT vendor, vendor_template_ref_enc AS sealed, dedupe_fingerprint,
             consent_record_id IS NOT NULL AS consented, rotated_at IS NOT NULL AS rotated
        FROM face_templates WHERE user_id = ${memberId}::uuid`);
    return row;
  };
  const fingerprint = () => crypto.getRandomValues(new Uint8Array(32));

  test('a passed check stores the template sealed for its row, with the consent; a second pass rotates it', async () => {
    const member = await newMember();
    const sessionId = await passed(member, 5);
    await runJob(sessionId);
    const row = await template(member);
    expect(row).toMatchObject({
      vendor: 'test',
      consented: true,
      rotated: false,
      dedupe_fingerprint: null,
    });
    const [vendorSession] = await worker.db.execute<{ v: string }>(
      sql`SELECT vendor_session_id AS v FROM liveness_sessions WHERE id = ${sessionId}::uuid`,
    );
    const opened = await cipher.decrypt(
      FACE_TEMPLATE_REF_COLUMN,
      member,
      new Uint8Array(row!.sealed as Buffer),
    );
    expect(new TextDecoder().decode(opened)).toBe(`ref:${vendorSession!.v}`);
    // The reference is not stored in the clear.
    expect(Buffer.from(row!.sealed as Buffer).includes(Buffer.from('ref:'))).toBe(false);
    // Done once: the same session runs again as a no-op.
    await runJob(sessionId);
    expect((await template(member))!.rotated).toBe(false);
    await runJob(await passed(member, 0));
    expect((await template(member))!.rotated).toBe(true);
  });

  test('the same face on another account is linked for review; a ban-retained one sends the session to manual review', async () => {
    const shared = fingerprint();
    const live = await newMember();
    await runJob(await passed(live), { fingerprint: shared });
    const second = await newMember();
    const secondSession = await passed(second);
    await runJob(secondSession, { fingerprint: shared });
    const [link] = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT link_type, confidence::float AS confidence, review_status FROM identity_links
       WHERE user_id = LEAST(${live}::uuid, ${second}::uuid) AND linked_user_id = GREATEST(${live}::uuid, ${second}::uuid)`);
    expect(link).toEqual({ link_type: 'face', confidence: 1, review_status: 'unreviewed' });
    const [review] = await worker.db.execute<{ manual: boolean }>(
      sql`SELECT sent_to_manual_review AS manual FROM liveness_sessions WHERE id = ${secondSession}::uuid`,
    );
    expect(review!.manual).toBe(false);

    const banned = await newMember('banned');
    const evadeFp = fingerprint();
    await worker.db.execute(sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint, deleted_at, retained_for_ban)
      VALUES (${banned}::uuid, 'test', '\\x01'::bytea, ${Buffer.from(evadeFp)}, now(), true)`);
    const evader = await newMember();
    const evaderSession = await passed(evader);
    await runJob(evaderSession, { fingerprint: evadeFp });
    const [held] = await worker.db.execute<{ manual: boolean }>(
      sql`SELECT sent_to_manual_review AS manual FROM liveness_sessions WHERE id = ${evaderSession}::uuid`,
    );
    expect(held!.manual).toBe(true);
    // A deleted template not kept for a ban is never matched.
    const gone = await newMember();
    const goneFp = fingerprint();
    await worker.db.execute(sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint, deleted_at)
      VALUES (${gone}::uuid, 'test', '\\x01'::bytea, ${Buffer.from(goneFp)}, now())`);
    const fresh = await newMember();
    await runJob(await passed(fresh), { fingerprint: goneFp });
    const links = await worker.db.execute(sql`
      SELECT 1 FROM identity_links WHERE ${fresh}::uuid IN (user_id, linked_user_id)`);
    expect(links).toHaveLength(0);
  });

  test('P-1467 (GAP-MOD06-36, -22): the duplicate search links a similar face for review; a banned one adds the signal and manual review; it never decides', async () => {
    const sha = (value: string) => createHash('sha256').update(value).digest();
    const manual = async (sessionId: string) => {
      const [row] = await worker.db.execute<{ manual: boolean }>(
        sql`SELECT sent_to_manual_review AS manual FROM liveness_sessions WHERE id = ${sessionId}::uuid`,
      );
      return row!.manual;
    };
    const signals = (memberId: string) =>
      worker.db.execute<{ signal: string; weight: number; source_ref: string }>(sql`
        SELECT signal, weight::float AS weight, source_ref::text AS source_ref FROM trust_signals
         WHERE user_id = ${memberId}::uuid`);
    const linkOf = async (a: string, b: string) => {
      const [row] = await worker.db.execute<{ confidence: number; review_status: string }>(sql`
        SELECT confidence::float AS confidence, review_status FROM identity_links
         WHERE link_type = 'face' AND user_id = LEAST(${a}::uuid, ${b}::uuid)
           AND linked_user_id = GREATEST(${a}::uuid, ${b}::uuid)`);
      return row;
    };
    const searched: string[] = [];
    const search = (answer: () => Promise<DuplicateFaceMatch[] | null>): DuplicateFaceSearch => ({
      search: (faceId) => {
        searched.push(faceId);
        return answer();
      },
    });

    // Another live account with a face in the collection, and one kept for a ban.
    const live = await newMember();
    await worker.db.execute(sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, vendor_face_ref_hash)
      VALUES (${live}::uuid, ${AWS_REKOGNITION_VENDOR}, '\\x01'::bytea, ${sha(`live-${run}`)})`);
    const kept = await newMember('banned');
    await worker.db.execute(sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, vendor_face_ref_hash,
                                  deleted_at, retained_for_ban)
      VALUES (${kept}::uuid, ${AWS_REKOGNITION_VENDOR}, '\\x01'::bytea, ${sha(`kept-${run}`)},
              now(), true)`);

    // A similar live face: linked at its similarity, for a person; no signal, no manual review.
    const a = await newMember();
    const aSession = await passed(a, 1, AWS_REKOGNITION_VENDOR);
    await runJob(aSession, {
      duplicates: search(() => Promise.resolve([{ faceId: `live-${run}`, similarity: 91 }])),
    });
    expect(await linkOf(a, live)).toEqual({ confidence: 0.91, review_status: 'unreviewed' });
    expect(await manual(aSession)).toBe(false);
    expect([...(await signals(a))]).toEqual([]);
    // Its own FaceId's hash is kept, so a later search finds this member too.
    const [own] = await worker.db.execute<{ hash: string }>(sql`
      SELECT encode(vendor_face_ref_hash, 'hex') AS hash FROM face_templates
       WHERE user_id = ${a}::uuid`);
    expect(own!.hash).toBe(sha(searched.at(-1)!).toString('hex'));

    // A face kept for a ban: linked, the banned_face_match signal at trust.signal_weights'
    // weight, and manual review. No rejection: the session stays a pass.
    const b = await newMember();
    const bSession = await passed(b, 1, AWS_REKOGNITION_VENDOR);
    await runJob(bSession, {
      duplicates: search(() => Promise.resolve([{ faceId: `kept-${run}`, similarity: 97.5 }])),
    });
    expect(await linkOf(b, kept)).toEqual({ confidence: 0.975, review_status: 'unreviewed' });
    expect(await manual(bSession)).toBe(true);
    expect([...(await signals(b))]).toEqual([
      { signal: 'banned_face_match', weight: 1, source_ref: bSession },
    ]);
    const [stillPass] = await worker.db.execute<{ status: string }>(
      sql`SELECT status::text AS status FROM liveness_sessions WHERE id = ${bSession}::uuid`,
    );
    expect(stillPass!.status).toBe('pass');

    // Off (no threshold), or a session another vendor ran: no search, nothing linked.
    const c = await newMember();
    await runJob(await passed(c, 1, AWS_REKOGNITION_VENDOR), {
      duplicates: search(() => Promise.resolve(null)),
    });
    const before = searched.length;
    const d = await newMember();
    await runJob(await passed(d), {
      duplicates: search(() => Promise.resolve([{ faceId: `live-${run}`, similarity: 99 }])),
    });
    expect(searched.length).toBe(before);
    for (const member of [c, d]) {
      expect(
        await worker.db.execute(sql`
          SELECT 1 FROM identity_links WHERE ${member}::uuid IN (user_id, linked_user_id)`),
      ).toHaveLength(0);
    }

    // A failing search: the attempt fails and nothing is stored, so the retry does it all again;
    // the attempt that exhausts the retries stores the template and sends the session to a person.
    const e = await newMember();
    const eSession = await passed(e, 1, AWS_REKOGNITION_VENDOR);
    const failing = search(() => Promise.reject(new Error('rekognition 503')));
    await expect(runJob(eSession, { duplicates: failing, lastAttempt: false })).rejects.toThrow(
      'rekognition 503',
    );
    expect(await template(e)).toBeUndefined();
    expect(await manual(eSession)).toBe(false);
    await runJob(eSession, { duplicates: failing, lastAttempt: true });
    expect(await template(e)).toBeDefined();
    expect(await manual(eSession)).toBe(true);
    expect([...(await signals(e))]).toEqual([]);
  });

  test('each trigger alone sends the session to manual review: a ban-retained template, a banned account', async () => {
    const manual = async (sessionId: string) => {
      const [row] = await worker.db.execute<{ manual: boolean }>(
        sql`SELECT sent_to_manual_review AS manual FROM liveness_sessions WHERE id = ${sessionId}::uuid`,
      );
      return row!.manual;
    };
    // A template kept for a ban, on an account not (or no longer) marked banned.
    const kept = await newMember();
    const keptFp = fingerprint();
    await worker.db.execute(sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint, deleted_at, retained_for_ban)
      VALUES (${kept}::uuid, 'test', '\\x01'::bytea, ${Buffer.from(keptFp)}, now(), true)`);
    const first = await newMember();
    const firstSession = await passed(first);
    await runJob(firstSession, { fingerprint: keptFp });
    expect(await manual(firstSession)).toBe(true);
    // A live template on an account marked banned.
    const banned = await newMember('banned');
    const bannedFp = fingerprint();
    await worker.db.execute(sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
      VALUES (${banned}::uuid, 'test', '\\x01'::bytea, ${Buffer.from(bannedFp)})`);
    const second = await newMember();
    const secondSession = await passed(second);
    await runJob(secondSession, { fingerprint: bannedFp });
    expect(await manual(secondSession)).toBe(true);
  });

  test('a photo accepted before the face check is hidden when it then fails the match (rule 10)', async () => {
    const member = await newMember();
    const main = await activeMedia(member, 'photo', 1, true);
    const second = await activeMedia(member, 'photo', 2);
    const clip = await activeMedia(member, 'clip', 3);
    // The second photo does not match; the clip needs a person to look.
    let call = 0;
    await runJob(await passed(member), {
      face: (kind) =>
        kind === 'clip' ? 'manual_review' : (call += 1) === 2 ? 'no_match' : 'match',
    });
    const state = async (id: string) => {
      const [row] = await worker.db.execute<Record<string, unknown>>(sql`
        SELECT status::text AS status, face_match::text AS face_match,
               EXISTS (SELECT 1 FROM profile_media WHERE media_id = a.id) AS slotted,
               (SELECT hidden_reason FROM profile_media WHERE media_id = a.id) AS hidden_reason,
               (SELECT array_agg(kind::text) FROM moderation_cases WHERE source_id = a.id) AS cases
          FROM media_assets a WHERE id = ${id}::uuid`);
      return row!;
    };
    // P-1024: a match is recorded too, so a retry does not match it again.
    expect(await state(main)).toMatchObject({
      status: 'active',
      face_match: 'match',
      slotted: true,
    });
    expect(await state(second)).toMatchObject({
      status: 'processing',
      face_match: 'no_match',
      slotted: false,
      cases: null,
    });
    expect(await state(clip)).toMatchObject({
      status: 'processing',
      face_match: 'manual_review',
      slotted: true,
      hidden_reason: 'moderation',
      cases: ['face_mismatch_review'],
    });
  });

  test('a matcher that fails mid-pass after the template is stored: the retry finishes the pass without matching again what was done (P-1024)', async () => {
    const member = await newMember();
    const first = await activeMedia(member, 'photo', 1, true);
    const second = await activeMedia(member, 'photo', 2);
    const session = await passed(member);
    let calls = 0;
    // The first attempt: the template is stored, the first photo matches, the matcher then fails.
    await expect(
      runJob(session, {
        face: () => {
          calls += 1;
          if (calls === 2) throw new Error('matcher unavailable');
          return 'match';
        },
      }),
    ).rejects.toThrow('matcher unavailable');
    expect(await template(member)).toBeDefined();
    const faceOf = async (id: string) => {
      const [row] = await worker.db.execute<{ face_match: string; status: string }>(sql`
        SELECT face_match::text AS face_match, status::text AS status FROM media_assets WHERE id = ${id}::uuid`);
      return row!;
    };
    expect([(await faceOf(first)).face_match, (await faceOf(second)).face_match]).toEqual([
      'match',
      'not_required',
    ]);
    // The retry: no longer "due" for a template, yet it finishes the pass, on the second only.
    let retried = 0;
    await runJob(session, {
      face: () => {
        retried += 1;
        return 'no_match';
      },
    });
    expect(retried).toBe(1);
    expect(await faceOf(first)).toEqual({ face_match: 'match', status: 'active' });
    expect(await faceOf(second)).toEqual({ face_match: 'no_match', status: 'processing' });
    // Done: a further run finds nothing to do.
    let again = 0;
    await runJob(session, { face: () => ((again += 1), 'no_match') });
    expect(again).toBe(0);
  });

  test('without a field-encryption key, or with the placeholder in production, nothing is stored', async () => {
    const member = await newMember();
    const sessionId = await passed(member);
    await expect(runJob(sessionId, { noCipher: true })).rejects.toThrow('field encryption');
    expect(await template(member)).toBeUndefined();
    await expect(
      placeholderTemplateSource('production').fetchTemplate({
        vendor: 'aws',
        vendorSessionId: 'x',
      }),
    ).rejects.toThrow('GAP-MOD06-19');
    const local = await placeholderTemplateSource('local').fetchTemplate({
      vendor: 'aws',
      vendorSessionId: 's1',
    });
    expect(local.dedupeFingerprint).toBeNull();
  });

  test('a pass whose template was withdrawn is not resumed: a photo still unmatched is not compared (P-1024)', async () => {
    const member = await newMember();
    const session = await passed(member, 30);
    await runJob(session);
    expect(await template(member)).toBeDefined();
    // Consent withdrawn: the template deleted and a withdrawn consent row; then a photo is added.
    await worker.db.execute(
      sql`UPDATE face_templates SET deleted_at = now() WHERE user_id = ${member}::uuid`,
    );
    await worker.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${member}::uuid, 'biometric', 'withdrawn', '1.0', 'PM4', now() - interval '10 minutes')`);
    const photo = await activeMedia(member, 'photo', 1);
    let compared = 0;
    await runJob(session, { face: () => ((compared += 1), 'no_match') });
    expect(compared).toBe(0);
    const [row] = await worker.db.execute<{ face_match: string }>(sql`
      SELECT face_match::text AS face_match FROM media_assets WHERE id = ${photo}::uuid`);
    expect(row!.face_match).toBe('not_required');
  });

  test('after a withdrawal an older pass stores nothing; a pass after a new grant does', async () => {
    const member = await newMember();
    const before = await passed(member, 30);
    await runJob(before);
    expect(await template(member)).toBeDefined();
    // Consent withdrawn (P-0416): the template deleted and a withdrawn consent row.
    await worker.db.execute(
      sql`UPDATE face_templates SET deleted_at = now() WHERE user_id = ${member}::uuid`,
    );
    await worker.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${member}::uuid, 'biometric', 'withdrawn', '1.0', 'PM4', now() - interval '10 minutes')`);
    const sent: string[] = [];
    const queue = {
      upsert: (_name: string, data: { session_id: string }) => (
        sent.push(data.session_id),
        Promise.resolve({ jobs: ['job'], updated: 0, inserted: 1 })
      ),
    };
    await pollLivenessTemplates({ database: worker, queue: queue as never, batchSize: 500 });
    expect(sent).not.toContain(before);
    await runJob(before);
    const [after] = await worker.db.execute<{ deleted: boolean }>(
      sql`SELECT deleted_at IS NOT NULL AS deleted FROM face_templates WHERE user_id = ${member}::uuid`,
    );
    expect(after!.deleted).toBe(true);
    // A pass from before a new grant still does not count; one after it does.
    await worker.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${member}::uuid, 'biometric', 'granted', '1.0', 'B3', now() - interval '5 minutes')`);
    const stale = await passed(member, 8);
    await runJob(stale);
    expect((await template(member))!.consented).toBe(true);
    const [still] = await worker.db.execute<{ deleted: boolean }>(
      sql`SELECT deleted_at IS NOT NULL AS deleted FROM face_templates WHERE user_id = ${member}::uuid`,
    );
    expect(still!.deleted).toBe(true);
    await runJob(await passed(member, 1));
    const [stored] = await worker.db.execute<{ deleted: boolean; consent_action: string }>(sql`
      SELECT f.deleted_at IS NOT NULL AS deleted, c.action::text AS consent_action
        FROM face_templates f JOIN consent_records c ON c.id = f.consent_record_id
       WHERE f.user_id = ${member}::uuid`);
    expect(stored).toEqual({ deleted: false, consent_action: 'granted' });
  });

  test('a check running when consent is withdrawn and passing afterwards stores nothing', async () => {
    const member = await newMember();
    // Granted an hour ago (newMember); withdrawn 10 minutes ago, while the check was running.
    await worker.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${member}::uuid, 'biometric', 'withdrawn', '1.0', 'PM4', now() - interval '10 minutes')`);
    // Started before the withdrawal, completed as a pass after it.
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status, created_at, completed_at)
      VALUES (${member}::uuid, 'test', ${crypto.randomUUID()}, 1, 'pass',
              now() - interval '20 minutes', now() - interval '2 minutes')
      RETURNING id::text AS id`);
    const sent: string[] = [];
    const queue = {
      upsert: (_name: string, data: { session_id: string }) => (
        sent.push(data.session_id),
        Promise.resolve({ jobs: ['job'], updated: 0, inserted: 1 })
      ),
    };
    await pollLivenessTemplates({ database: worker, queue: queue as never, batchSize: 500 });
    expect(sent).not.toContain(row!.id);
    await runJob(row!.id);
    expect(await template(member)).toBeUndefined();
  });

  test('the poller sends passed sessions without a template, once each', async () => {
    const member = await newMember();
    const due = await passed(member);
    const sent: { name: string; data: unknown; key: unknown }[] = [];
    const queue = {
      upsert: (name: string, data: object, options?: { singletonKey?: string }) => (
        sent.push({ name, data, key: options?.singletonKey }),
        Promise.resolve({ jobs: ['job'], updated: 0, inserted: 1 })
      ),
    };
    await pollLivenessTemplates({ database: worker, queue: queue as never, batchSize: 500 });
    expect(sent).toContainEqual({
      name: LIVENESS_TEMPLATE_JOB,
      data: { session_id: due },
      key: due,
    });
    await runJob(due);
    sent.length = 0;
    await pollLivenessTemplates({ database: worker, queue: queue as never, batchSize: 500 });
    expect(sent.some((job) => (job.data as { session_id: string }).session_id === due)).toBe(false);
  });
});
