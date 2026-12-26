import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { createEntitlementResolver } from '@1minitman/entitlements';
import { startLocalS3, type LocalS3 } from '@1minitman/storage/testing';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { createR2Storage } from '../../platform/storage';
import {
  createAbuseRuleEvaluator,
  postgresAbuseHitRecorder,
  postgresAbuseRuleSource,
} from '../member-identity';
import { postgresEntitlementSource } from '../member-identity/infrastructure/account-repository';
import { createMediaService, type MediaService } from './application/media';
import type { MediaJobQueue } from './application/ports';
import { createProfileService } from './application/profile';
import { mountMediaRoutes } from './http/media-routes';
import { postgresMediaStore } from './infrastructure/media-store';
import { postgresProfileStore } from './infrastructure/profile-store';

// MOD-04-API-04 (P-0387; plan §4.3 rules 6–13) on PostgreSQL and the R2 stand-in. The stand-in
// (`@1minitman/storage/testing`, GAP-MOD04-11) checks every presigned SigV4 signature with the
// shared signer, so an upload with another type or size than the URL signed is refused there, and
// it keeps the bodies in memory for HEAD and GET. Every upload below goes through the real
// presigned URL. The clock is injected; every member is synthetic and removed afterwards.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const QUARANTINE = 'media-quarantine';
const buckets = {
  quarantine: QUARANTINE,
  originals: 'media-originals',
  variants: 'media-variants',
  exports: 'exports',
  backups: 'backups',
};
const START = new Date('2026-12-12T09:00:00.000Z');

const sha = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const bodyOf = (bytes: number, seed = 1) => new Uint8Array(bytes).map((_, i) => (i * seed) % 251);
/** The first bytes of each evidence type (the signature checked on complete, GAP-MOD04-43). */
const SIGNATURES: Record<string, number[]> = {
  'image/jpeg': [0xff, 0xd8, 0xff, 0xe0],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'image/heic': [0, 0, 0, 0x18, ...Array.from('ftypheic', (c) => c.charCodeAt(0))],
  'application/pdf': Array.from('%PDF-1.7', (c) => c.charCodeAt(0)),
  // P-0518 (TRX-304): every upload kind's types are checked, so the profile bodies carry theirs.
  'video/mp4': [0, 0, 0, 0x18, ...Array.from('ftypisom', (c) => c.charCodeAt(0))],
  'video/quicktime': [0, 0, 0, 0x14, ...Array.from('ftypqt  ', (c) => c.charCodeAt(0))],
  'audio/ogg': Array.from('OggS', (c) => c.charCodeAt(0)),
};
/** A body that starts like `mime` (or like nothing, for a type with no signature here). */
const signedBody = (mime: string, bytes: number, seed = 1) => {
  const body = bodyOf(bytes, seed);
  body.set(SIGNATURES[mime] ?? [], 0);
  return body;
};

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'member media on PostgreSQL and R2 (MOD-04-API-04)',
  () => {
    let database: Database;
    let admin: Database;
    let local: LocalS3;
    let clock = START;
    let enqueued: string[] = [];
    let failEnqueue = false;
    let service: MediaService;
    let productionService: MediaService;
    let stagingService: MediaService;
    let app: ReturnType<typeof createRouter>;
    let readOwn: (memberId: string) => Promise<unknown>;

    const ports: MemberAuthPorts = {
      // The bearer token is the member's id: enough for a test of the routes behind the guard.
      tokens: {
        verify: (token) =>
          Promise.resolve({ memberId: token, sessionId: token, clientKind: 'app' }),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(false) },
      accountStatus: { statusOf: () => Promise.resolve('active') },
    };

    const appWith = async (maxUploads: number) => {
      const policies = createPolicyStore(
        staticPolicySource([
          {
            key: 'media.upload',
            scope: 'account',
            maxRequests: maxUploads,
            windowSeconds: 3600,
            lockoutSeconds: null,
            algorithm: 'sliding_window',
            isActive: true,
          },
        ]),
      );
      await policies.reload();
      const root = createRouter();
      root.use('*', requestContext(createLogger('error')));
      root.onError(errorHandler);
      root.notFound(notFoundHandler);
      const v1 = createRouter().basePath('/v1') as Router;
      mountMediaRoutes(v1, {
        guards: createMemberGuards(ports),
        rateLimits: { policies, limiter: createMemoryRateLimiter() },
        media: service,
      });
      root.route('/', v1);
      return root;
    };

    beforeAll(async () => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
      local = startLocalS3({ now: () => clock });
      const entitlements = createEntitlementResolver({
        source: postgresEntitlementSource(database),
      });
      const queue: MediaJobQueue = {
        enqueue: (job) => {
          if (failEnqueue) return Promise.reject(new Error('queue down'));
          // The contract WRK-01 builds on: exactly `{ media_id }`, singleton key the media id.
          expect(Object.keys(job.data)).toEqual(['media_id']);
          expect(job.singletonKey).toBe(job.data.media_id);
          enqueued.push(`${job.name}:${job.data.media_id}`);
          return Promise.resolve();
        },
      };
      const parts = {
        store: postgresMediaStore(database),
        storage: createR2Storage({
          endpoint: local.endpoint,
          ...local.credentials,
          buckets,
          now: () => clock,
        }),
        entitlements,
        queue,
        logger: createLogger('error'),
        now: () => clock,
      };
      service = createMediaService(parts);
      // The same service as production runs it (GAP-MOD04-43: no PDF evidence there yet).
      productionService = createMediaService({ ...parts, appEnv: 'production' });
      stagingService = createMediaService({ ...parts, appEnv: 'staging' });
      const profile = createProfileService({
        store: postgresProfileStore(database),
        entitlements,
        abuse: createAbuseRuleEvaluator({
          source: postgresAbuseRuleSource(database),
          hits: postgresAbuseHitRecorder(database),
          logger: createLogger('error'),
        }),
      });
      readOwn = (memberId) => profile.readOwn(memberId);
      app = await appWith(1000);
    });
    afterAll(async () => {
      await admin.db.execute(sql`
      DELETE FROM moderation_cases WHERE subject_user_id IN
        (SELECT id FROM users WHERE email LIKE ${`media.${run}.%`})`);
      // `consent_records` is append-only: its trigger refuses even the cascade, so the fixture
      // consents go first with triggers off, as in onboarding.integration.test.ts.
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id IN
                 (SELECT id FROM users WHERE email LIKE ${`media.${run}.%`})`;
      });
      await owner.end();
      await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`media.${run}.%`}`);
      await database.close();
      await admin.close();
      await local.stop();
    });
    beforeEach(() => {
      clock = START;
      enqueued = [];
      failEnqueue = false;
    });

    let n = 0;
    const newMember = async (
      options: {
        role?: 'BASIC' | 'PENDING_REVIEW' | 'ACTIVE' | 'CLASSIC';
        consent?: boolean;
        country?: string;
      } = {},
    ) => {
      n += 1;
      const role = options.role ?? 'ACTIVE';
      // BASIC and PENDING_REVIEW are not verified yet (MOD-06 rule 11).
      const verified = role !== 'BASIC' && role !== 'PENDING_REVIEW';
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, role, plan,
                         is_verified, verified_at, country)
      VALUES (${`media.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10,
              ${role}::member_role_t, ${role === 'CLASSIC' ? 'premium' : 'free'}::plan_t,
              ${verified}, ${verified ? sql`now()` : sql`NULL`},
              ${options.country ?? 'NG'})
      RETURNING id::text AS id`);
      const id = row!.id;
      await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${id}::uuid, ${`Med${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
      if (options.consent ?? true) await consent(id, 'granted');
      return id;
    };
    const consent = (id: string, action: 'granted' | 'withdrawn') =>
      admin.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code)
      VALUES (${id}::uuid, 'biometric', ${action}::consent_action_t, 'v1', 'B3')`);

    const call = (member: string, method: string, path: string, body?: unknown, on = app) =>
      on.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${member}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

    interface Grant {
      media_id: string;
      url: string;
      headers: Record<string, string>;
      expires_at: string;
    }
    const askUrl = async (
      member: string,
      over: {
        kind?: string;
        mime_type?: string;
        bytes?: number;
        sha256?: string;
        upgrade_plan?: string;
      } = {},
      body = signedBody(over.mime_type ?? 'image/jpeg', over.bytes ?? 1000),
    ) => {
      const res = await call(member, 'POST', '/v1/media/upload-url', {
        kind: 'photo',
        mime_type: 'image/jpeg',
        bytes: body.byteLength,
        sha256: sha(body),
        ...over,
      });
      return { res, body };
    };
    const put = (grant: Grant, body: Uint8Array) =>
      fetch(grant.url, { method: 'PUT', headers: grant.headers, body });
    /** Upload-url, PUT through the presigned URL, complete: the asset's id. */
    const upload = async (member: string, kind = 'photo', seed = n * 7 + 3) => {
      const mime =
        kind === 'clip'
          ? 'video/mp4'
          : ['voice_prompt', 'voice_intro', 'chat_voice'].includes(kind)
            ? 'audio/ogg'
            : 'image/jpeg';
      // Each body starts like its type: every upload's signature is checked on complete (TRX-304).
      const body = signedBody(mime, 1000, seed);
      const { res } = await askUrl(member, { kind, mime_type: mime }, body);
      expect(res.status).toBe(200);
      const grant = (await res.json()) as Grant;
      expect((await put(grant, body)).status).toBe(200);
      const done = await call(member, 'POST', `/v1/media/${grant.media_id}/complete`);
      expect(done.status).toBe(200);
      return grant.media_id;
    };
    /** What MOD-04-WRK-01 will do on a pass: the asset becomes active. */
    const activate = (mediaId: string) =>
      admin.db.execute(sql`
      UPDATE media_assets SET status = 'active', face_match = 'match', moderation_status = 'approved'
       WHERE id = ${mediaId}::uuid`);
    const makeMain = (mediaId: string) =>
      admin.db.execute(
        sql`UPDATE profile_media SET is_main = true WHERE media_id = ${mediaId}::uuid`,
      );
    const slotsOf = async (member: string) =>
      (
        await admin.db.execute<{
          media_id: string;
          kind: string;
          position: number;
          is_main: boolean;
        }>(
          sql`SELECT media_id::text AS media_id, kind::text AS kind, position, is_main
              FROM profile_media WHERE user_id = ${member}::uuid ORDER BY kind, position`,
        )
      ).map((row) => ({ ...row, position: Number(row.position) }));
    const assetRow = async (mediaId: string) => {
      const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT status::text AS status, face_match::text AS face_match, storage_key, mime_type, bytes,
             encode(sha256, 'hex') AS sha256, deleted_at, purge_after
        FROM media_assets WHERE id = ${mediaId}::uuid`);
      return row!;
    };

    describe('POST /v1/media/upload-url (rules 6–8)', () => {
      test('a photo: a presigned PUT to quarantine that signs the type and size, for the configured life', async () => {
        const member = await newMember();
        const { res, body } = await askUrl(member);
        expect(res.status).toBe(200);
        const grant = (await res.json()) as Grant;
        const url = new URL(grant.url);
        expect(url.origin).toBe(local.endpoint);
        expect(url.pathname).toBe(`/${QUARANTINE}/u/${member}/${grant.media_id}`);
        // P-1053: create-only (If-None-Match signed and returned); 0310 set the seeded life to 300.
        expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe(
          'content-length;content-type;host;if-none-match',
        );
        expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
        expect(grant.headers).toEqual({
          'Content-Type': 'image/jpeg',
          'If-None-Match': '*',
          'Content-Length': '1000',
        });
        expect(grant.expires_at).toBe(new Date(START.getTime() + 300_000).toISOString());
        expect(await assetRow(grant.media_id)).toMatchObject({
          status: 'quarantine',
          storage_key: `u/${member}/${grant.media_id}`,
          mime_type: 'image/jpeg',
          bytes: 1000,
          sha256: sha(body),
          deleted_at: null,
        });
        // The store takes exactly what was signed, and nothing else.
        expect((await put(grant, bodyOf(999))).status).toBe(403);
        expect(
          (
            await put(
              { ...grant, headers: { ...grant.headers, 'Content-Type': 'image/png' } },
              body,
            )
          ).status,
        ).toBe(403);
        expect((await put(grant, body)).status).toBe(200);
        expect(local.objects.get(`${QUARANTINE}/u/${member}/${grant.media_id}`)?.body).toEqual(
          body,
        );
      });

      test('the same kind and hash while the upload is open: the same media id with a fresh URL', async () => {
        const member = await newMember();
        const body = bodyOf(1200, 5);
        const first = (await (await askUrl(member, {}, body)).res.json()) as Grant;
        clock = new Date(START.getTime() + 60_000);
        const again = (await (await askUrl(member, {}, body)).res.json()) as Grant;
        expect(again.media_id).toBe(first.media_id);
        expect(again.url).not.toBe(first.url);
        expect(again.expires_at).toBe(new Date(clock.getTime() + 300_000).toISOString());
        // A changed declaration of the same file is taken over by the open upload.
        const png = (await (
          await askUrl(member, { mime_type: 'image/png' }, body)
        ).res.json()) as Grant;
        expect(png.media_id).toBe(first.media_id);
        expect((await assetRow(first.media_id)).mime_type).toBe('image/png');
        const [count] = await admin.db.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM media_assets WHERE user_id = ${member}::uuid`,
        );
        expect(count!.n).toBe(1);
      });

      test('a kind that is not an upload kind is 422', async () => {
        const member = await newMember();
        const { res } = await askUrl(member, { kind: 'call_recording' });
        expect(res.status).toBe(422);
      });

      test('a type not listed for the kind is 415; a size over its limit is 413 with the limit', async () => {
        const member = await newMember();
        const type = await askUrl(member, { mime_type: 'image/gif' });
        expect(type.res.status).toBe(415);
        expect((await json(type.res)).reason).toBe('unsupported_media_type');
        const clipType = await askUrl(member, { kind: 'clip', mime_type: 'image/jpeg' });
        expect(clipType.res.status).toBe(415);
        const big = await askUrl(member, {
          kind: 'voice_prompt',
          mime_type: 'audio/ogg',
          bytes: 2_097_153,
        });
        expect(big.res.status).toBe(413);
        expect(await json(big.res)).toMatchObject({
          reason: 'payload_too_large',
          limit: 2_097_152,
        });
      });

      test('photos and clips are refused only while biometric consent is withdrawn: none, granted and re-granted upload; withdrawn is 403 consent_missing (rule 7)', async () => {
        // None yet (P-0671, TRX-451): MOD-06 asks for the grant after a main photo, so a first photo
        // and a clip are allowed; the worker matches no face without a live template.
        const none = await newMember({ consent: false });
        expect((await askUrl(none, {}, bodyOf(10))).res.status).toBe(200);
        expect((await askUrl(none, { kind: 'clip', mime_type: 'video/mp4' })).res.status).toBe(200);
        expect(
          (await askUrl(none, { kind: 'voice_prompt', mime_type: 'audio/ogg' })).res.status,
        ).toBe(200);

        // Granted: allowed.
        const member = await newMember();
        expect((await askUrl(member, {}, bodyOf(10))).res.status).toBe(200);

        // Withdrawn: photos and clips are refused; a voice prompt is no face and is not.
        await consent(member, 'withdrawn');
        const refused = await askUrl(member, {}, bodyOf(10, 2));
        expect(refused.res.status).toBe(403);
        expect((await json(refused.res)).reason).toBe('consent_missing');
        expect((await askUrl(member, { kind: 'clip', mime_type: 'video/mp4' })).res.status).toBe(
          403,
        );
        expect(
          (await askUrl(member, { kind: 'voice_prompt', mime_type: 'audio/ogg' })).res.status,
        ).toBe(200);

        // Re-granted after the withdrawal: the newest record decides, so allowed again.
        await consent(member, 'granted');
        expect((await askUrl(member, {}, bodyOf(10, 2))).res.status).toBe(200);
      });

      test('the cap counts slots and open uploads: the next one is 403 entitlement with the upsell (rule 6)', async () => {
        const member = await newMember({ role: 'ACTIVE' }); // 3 photos, 1 clip
        await upload(member, 'photo', 11);
        await upload(member, 'photo', 12);
        // A third, not completed: it holds a place.
        expect((await askUrl(member, {}, bodyOf(500, 13))).res.status).toBe(200);
        const over = await askUrl(member, {}, bodyOf(500, 14));
        expect(over.res.status).toBe(403);
        expect(await json(over.res)).toMatchObject({
          reason: 'entitlement',
          entitlement: 'media.photos_max',
          upsell: 'D15?plan=premium',
          limit: 3,
          used: 3,
        });
        // The open upload's repeat is not a new place.
        expect((await askUrl(member, {}, bodyOf(500, 13))).res.status).toBe(200);
        // Clips are counted apart.
        expect((await askUrl(member, { kind: 'clip', mime_type: 'video/mp4' })).res.status).toBe(
          200,
        );

        const basic = await newMember({ role: 'BASIC' }); // 1 photo, no clip
        const clip = await askUrl(basic, { kind: 'clip', mime_type: 'video/mp4' });
        expect(await json(clip.res)).toMatchObject({
          reason: 'entitlement',
          entitlement: 'media.clips_max',
          upsell: 'B0',
          limit: 0,
        });
        // A deleted upload frees its place.
        const one = (await (await askUrl(basic, {}, bodyOf(10, 2))).res.json()) as Grant;
        expect((await askUrl(basic, {}, bodyOf(10, 3))).res.status).toBe(403);
        expect((await call(basic, 'DELETE', `/v1/me/media/${one.media_id}`)).status).toBe(200);
        expect((await askUrl(basic, {}, bodyOf(10, 3))).res.status).toBe(200);
      });

      test('MOD-06 rule 11: a member in PENDING_REVIEW stages media to PENDING_REVIEW’s own entitlement values, read from role_entitlements', async () => {
        const [photos, clips] = await Promise.all(
          ['media.photos_max', 'media.clips_max'].map(async (key) => {
            const [row] = await admin.db.execute<{ value: unknown }>(sql`
              SELECT value FROM role_entitlements
               WHERE role = 'PENDING_REVIEW' AND entitlement_key = ${key}`);
            return Number(row?.value);
          }),
        );
        expect(photos).toBeGreaterThan(0);
        const member = await newMember({ role: 'PENDING_REVIEW' });
        for (let i = 0; i < photos!; i += 1) {
          expect((await askUrl(member, {}, bodyOf(500, 30 + i))).res.status).toBe(200);
        }
        const over = await askUrl(member, {}, bodyOf(500, 60));
        expect(over.res.status).toBe(403);
        expect(await json(over.res)).toMatchObject({
          entitlement: 'media.photos_max',
          limit: photos,
          used: photos,
        });
        const clip = await askUrl(member, { kind: 'clip', mime_type: 'video/mp4' });
        if (clips! > 0) expect(clip.res.status).toBe(200);
        else
          expect(await json(clip.res)).toMatchObject({ entitlement: 'media.clips_max', limit: 0 });
      });

      test('P-0886 (TRX-068): in an upgrade flow a photo above the cap is taken and waits hidden for the plan; without the flow rule 6 still refuses', async () => {
        const member = await newMember({ role: 'ACTIVE' }); // 3 photos
        for (const seed of [61, 62, 63]) await upload(member, 'photo', seed);
        expect((await askUrl(member, {}, bodyOf(500, 64))).res.status).toBe(403);
        const asked = await askUrl(
          member,
          { upgrade_plan: 'premium' },
          signedBody('image/jpeg', 1000, 64),
        );
        expect(asked.res.status).toBe(200);
        const grant = (await asked.res.json()) as Grant;
        expect((await put(grant, asked.body)).status).toBe(200);
        expect((await call(member, 'POST', `/v1/media/${grant.media_id}/complete`)).status).toBe(
          200,
        );
        const [row] = await admin.db.execute<{ plan: string; reason: string; days: number }>(sql`
          SELECT a.upgrade_plan::text AS plan, pm.hidden_reason AS reason,
                 round(extract(epoch FROM pm.hidden_until - now()) / 86400)::int AS days
            FROM media_assets a JOIN profile_media pm ON pm.media_id = a.id
           WHERE a.id = ${grant.media_id}::uuid`);
        expect(row).toEqual({ plan: 'premium', reason: 'pending_upgrade', days: 30 });
        // The visible slots are the member's own three; the next without the flow is refused.
        expect((await slotsOf(member)).length).toBe(4);
        const over = await askUrl(member, {}, bodyOf(500, 65));
        expect(await json(over.res)).toMatchObject({ reason: 'entitlement', limit: 3, used: 4 });
        // Up to Premium's cap with the flow, then refused there too.
        const [cap] = await admin.db.execute<{ value: number }>(sql`
          SELECT value FROM role_entitlements
           WHERE role = 'CLASSIC' AND entitlement_key = 'media.photos_max'`);
        for (let seed = 66; seed < 66 + cap!.value - 4; seed += 1) {
          expect(
            (await askUrl(member, { upgrade_plan: 'premium' }, bodyOf(500, seed))).res.status,
          ).toBe(200);
        }
        const full = await askUrl(member, { upgrade_plan: 'premium' }, bodyOf(500, 99));
        expect(await json(full.res)).toMatchObject({ reason: 'entitlement', limit: cap!.value });
      });

      /** A photo through the flow (upload-url with `upgrade_plan`, the PUT, complete); its slot's hide. */
      const flowPhoto = async (member: string, plan: string, seed: number) => {
        const asked = await askUrl(
          member,
          { upgrade_plan: plan },
          signedBody('image/jpeg', 1000, seed),
        );
        expect(asked.res.status).toBe(200);
        const grant = (await asked.res.json()) as Grant;
        expect((await put(grant, asked.body)).status).toBe(200);
        expect((await call(member, 'POST', `/v1/media/${grant.media_id}/complete`)).status).toBe(
          200,
        );
        const [row] = await admin.db.execute<{ reason: string | null }>(sql`
          SELECT hidden_reason AS reason FROM profile_media WHERE media_id = ${grant.media_id}::uuid`);
        return row!.reason;
      };

      test('P-0886 (review of #863): the flow upload that brings the member exactly to their own cap stays visible; only the next waits', async () => {
        const member = await newMember({ role: 'ACTIVE' }); // 3 photos
        for (const seed of [81, 82]) await upload(member, 'photo', seed);
        expect(await flowPhoto(member, 'premium', 83)).toBeNull();
        expect(await flowPhoto(member, 'premium', 84)).toBe('pending_upgrade');
      });

      test('P-0886 (review of #863): a target plan with no photo limit is still held to the 20 slots', async () => {
        const [before] = await admin.db.execute<{ value: unknown }>(sql`
          SELECT value FROM role_entitlements
           WHERE role = 'SUPER' AND entitlement_key = 'media.photos_max'`);
        await admin.db.execute(sql`
          UPDATE role_entitlements SET value = 'null'::jsonb
           WHERE role = 'SUPER' AND entitlement_key = 'media.photos_max'`);
        try {
          const member = await newMember({ role: 'ACTIVE' });
          // Twenty photo slots of the member's own, as the flow would have left them.
          for (let position = 1; position <= 20; position += 1) {
            const [asset] = await admin.db.execute<{ id: string }>(sql`
              INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status,
                                        face_match, moderation_status)
              VALUES (${member}::uuid, 'photo', ${`t0886/${crypto.randomUUID()}`}, 'image/jpeg',
                      100, 'active', 'match', 'approved')
              RETURNING id::text AS id`);
            await admin.db.execute(sql`
              INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
              VALUES (${member}::uuid, ${asset!.id}::uuid, 'photo', ${position}, ${position === 1})`);
          }
          const refused = await askUrl(member, { upgrade_plan: 'gold' }, bodyOf(500, 91));
          expect(refused.res.status).toBe(403);
          expect(await json(refused.res)).toMatchObject({
            reason: 'entitlement',
            limit: 20,
            used: 20,
          });
        } finally {
          await admin.db.execute(sql`
            UPDATE role_entitlements SET value = ${JSON.stringify(before!.value)}::text::jsonb
             WHERE role = 'SUPER' AND entitlement_key = 'media.photos_max'`);
        }
        // Restored as it was: a number stays a number.
        const [after] = await admin.db.execute<{ value: unknown }>(sql`
          SELECT value FROM role_entitlements
           WHERE role = 'SUPER' AND entitlement_key = 'media.photos_max'`);
        expect(after!.value).toEqual(before!.value);
      });

      test('P-0886: the flow is ignored for an unverified member, a member already on the plan, and a kind with no slot', async () => {
        const basic = await newMember({ role: 'BASIC' }); // 1 photo
        await upload(basic, 'photo', 71);
        const refused = await askUrl(basic, { upgrade_plan: 'premium' }, bodyOf(500, 72));
        expect(await json(refused.res)).toMatchObject({ reason: 'entitlement', limit: 1 });
        const premium = await newMember({ role: 'CLASSIC' });
        const asked = await askUrl(premium, { upgrade_plan: 'premium' }, bodyOf(500, 73));
        expect(asked.res.status).toBe(200);
        const voice = await askUrl(premium, {
          kind: 'voice_prompt',
          mime_type: 'audio/ogg',
          upgrade_plan: 'gold',
        });
        expect(voice.res.status).toBe(200);
        const ids = [
          ((await asked.res.json()) as Grant).media_id,
          ((await voice.res.json()) as Grant).media_id,
        ];
        const plans = await admin.db.execute<{ plan: string | null }>(sql`
          SELECT upgrade_plan::text AS plan FROM media_assets
           WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`);
        expect(plans.map((p) => p.plan)).toEqual([null, null]);
      });

      // Every media write takes the member's advisory lock first, so two writes for one member (two
      // upload URLs for the last place) are counted one after the other, never both on "2 of 3"
      // (review of #385). Racing two requests did not overlap reliably enough to prove it, so the
      // lock is held here from another connection: the request must wait for it, then go through.
      test("a media write waits for the member's lock, then goes through", async () => {
        const member = await newMember({ role: 'ACTIVE' });
        let settled = false;
        let pending: Promise<{ res: Response }> | undefined;
        await admin.db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media:${member}`}, 0))`,
          );
          pending = askUrl(member, {}, bodyOf(500, 25)).then((result) => {
            settled = true;
            return result;
          });
          await Bun.sleep(750);
          expect(settled).toBe(false);
        });
        const { res } = await pending!;
        expect(res.status).toBe(200);
      });

      test('the media.upload rate limit comes first: 429 rate_limited', async () => {
        const member = await newMember({ consent: false });
        const limited = await appWith(1);
        const body = { kind: 'photo', mime_type: 'image/gif', bytes: 1, sha256: 'a'.repeat(64) };
        expect((await call(member, 'POST', '/v1/media/upload-url', body, limited)).status).toBe(
          415,
        );
        const res = await call(member, 'POST', '/v1/media/upload-url', body, limited);
        expect(res.status).toBe(429);
        expect((await json(res)).reason).toBe('rate_limited');
      });
    });

    describe('POST /v1/media/{id}/complete', () => {
      test('a photo moves to processing, takes the next free slot (not main) and is queued', async () => {
        const member = await newMember();
        const first = await upload(member, 'photo', 21);
        const body = signedBody('image/jpeg', 1000, 22);
        const grant = (await (await askUrl(member, {}, body)).res.json()) as Grant;
        expect((await put(grant, body)).status).toBe(200);
        enqueued = [];
        const res = await call(member, 'POST', `/v1/media/${grant.media_id}/complete`);
        expect(res.status).toBe(200);
        expect(await json(res)).toMatchObject({
          media_id: grant.media_id,
          kind: 'photo',
          status: 'processing',
          face_match: 'pending',
          slot: { media_id: grant.media_id, kind: 'photo', position: 2, is_main: false },
        });
        expect(enqueued).toEqual([`media.process:${grant.media_id}`]);
        expect(await slotsOf(member)).toEqual([
          { media_id: first, kind: 'photo', position: 1, is_main: false },
          { media_id: grant.media_id, kind: 'photo', position: 2, is_main: false },
        ]);
        // Completing again answers the state and queues nothing more.
        const again = await call(member, 'POST', `/v1/media/${grant.media_id}/complete`);
        expect(await json(again)).toMatchObject({ status: 'processing', slot: { position: 2 } });
        expect(enqueued).toEqual([`media.process:${grant.media_id}`]);
      });

      test('P-0877: a completed photo completes both flows’ media step (P4, GD4); a voice prompt completes none', async () => {
        const stepsOf = async (member: string) =>
          (
            await admin.db.execute<{ step: string }>(sql`
              SELECT flow::text || ':' || step AS step FROM upgrade_progress
               WHERE user_id = ${member}::uuid ORDER BY flow, step`)
          ).map((row) => row.step);
        const member = await newMember();
        expect(await stepsOf(member)).toEqual([]);
        await upload(member, 'photo', 41);
        expect(await stepsOf(member)).toEqual(['premium:media', 'gold:media']);
        const other = await newMember();
        await upload(other, 'voice_prompt', 42);
        expect(await stepsOf(other)).toEqual([]);
      });

      test('the hand-off is in the completing transaction: when it fails, nothing moves', async () => {
        const member = await newMember();
        const body = signedBody('image/jpeg', 1000, 23);
        const grant = (await (await askUrl(member, {}, body)).res.json()) as Grant;
        expect((await put(grant, body)).status).toBe(200);
        failEnqueue = true;
        const res = await call(member, 'POST', `/v1/media/${grant.media_id}/complete`);
        expect(res.status).toBe(500);
        expect((await assetRow(grant.media_id)).status).toBe('quarantine');
        expect(await slotsOf(member)).toEqual([]);
        failEnqueue = false;
        expect((await call(member, 'POST', `/v1/media/${grant.media_id}/complete`)).status).toBe(
          200,
        );
        expect(enqueued).toEqual([`media.process:${grant.media_id}`]);
      });

      test('evidence (P-0503): 503 while its limits are cleared; at the owner values no consent, no slot, queued; not a profile medium', async () => {
        const member = await newMember({ consent: false });
        const body = signedBody('image/jpeg', 1000, 31);
        const [saved] = await admin.db.execute<{ types: string; sizes: string }>(sql`
          SELECT (SELECT value::text FROM remote_config WHERE key = 'media.upload.mime_types') AS types,
                 (SELECT value::text FROM remote_config WHERE key = 'media.upload.max_bytes') AS sizes`);
        const before = await withRemoteConfigForTest(
          {
            'media.upload.mime_types': { ...JSON.parse(saved!.types), evidence: null },
            'media.upload.max_bytes': { ...JSON.parse(saved!.sizes), evidence: null },
          },
          () => askUrl(member, { kind: 'evidence', mime_type: 'image/jpeg' }, body),
        );
        const wrongType = await askUrl(member, { kind: 'evidence', mime_type: 'video/mp4' }, body);
        const tooLarge = await askUrl(
          member,
          { kind: 'evidence', mime_type: 'image/jpeg', bytes: 10_485_761 },
          body,
        );
        const id = await upload(member, 'evidence', 32);
        expect({
          before: [before.res.status, (await json(before.res)).reason],
          wrongType: wrongType.res.status,
          tooLarge: tooLarge.res.status,
          asset: (await assetRow(id)).status,
          slots: await slotsOf(member),
          queued: enqueued.includes(`media.process:${id}`),
          remove: (await call(member, 'DELETE', `/v1/me/media/${id}`)).status,
        }).toEqual({
          before: [503, 'dependency_unavailable'],
          wrongType: 415,
          tooLarge: 413,
          asset: 'processing',
          slots: [],
          queued: true,
          remove: 404,
        });
      });

      test('GAP-MOD04-43: production refuses PDF evidence (422 on mime_type) and still takes a JPEG; staging takes the PDF', async () => {
        const member = await newMember({ consent: false });
        const ask = async (target: typeof service, mime: string, seed: number) => {
          const body = signedBody(mime, 1500, seed);
          try {
            await target.uploadUrl(member, {
              kind: 'evidence',
              mime_type: mime,
              bytes: body.byteLength,
              sha256: sha(body),
            });
            return 'ok';
          } catch (error) {
            const problem = error as { code?: string; details?: { errors?: { path: string }[] } };
            return `${problem.code}:${problem.details?.errors?.map((e) => e.path).join(',') ?? ''}`;
          }
        };
        expect({
          productionPdf: await ask(productionService, 'application/pdf', 61),
          productionJpeg: await ask(productionService, 'image/jpeg', 62),
          stagingPdf: await ask(stagingService, 'application/pdf', 63),
        }).toEqual({
          productionPdf: 'validation:mime_type',
          productionJpeg: 'ok',
          stagingPdf: 'ok',
        });
      });

      test('P-0518: a type an admin allows but with no known signature is refused at upload-url (415), before any upload', async () => {
        const member = await newMember();
        const [saved] = await admin.db.execute<{ types: string }>(sql`
          SELECT value::text AS types FROM remote_config WHERE key = 'media.upload.mime_types'`);
        const types = JSON.parse(saved!.types) as Record<string, string[]>;
        const asked = await withRemoteConfigForTest(
          {
            'media.upload.mime_types': {
              ...types,
              voice_prompt: [...types.voice_prompt!, 'audio/mpeg'],
            },
          },
          () => askUrl(member, { kind: 'voice_prompt', mime_type: 'audio/mpeg' }, bodyOf(500, 81)),
        );
        expect([asked.res.status, (await json(asked.res)).reason]).toEqual([
          415,
          'unsupported_media_type',
        ]);
      });

      test('P-0518: a photo, clip or voice prompt not starting like its declared type is refused and discarded; each real one completes', async () => {
        const member = await newMember({ role: 'CLASSIC' }); // Premium: room for 3 photos and 2 clips
        const send = async (kind: string, mime: string, body: ReturnType<typeof bodyOf>) => {
          const { res } = await askUrl(member, { kind, mime_type: mime }, body);
          expect(res.status).toBe(200);
          const grant = (await res.json()) as Grant;
          expect((await put(grant, body)).status).toBe(200);
          const done = await call(member, 'POST', `/v1/media/${grant.media_id}/complete`);
          return {
            status: done.status,
            cause: done.status === 200 ? null : (await json(done)).cause,
            inQuarantine: local.objects.has(`${QUARANTINE}/u/${member}/${grant.media_id}`),
          };
        };
        const ok = { status: 200, cause: null, inQuarantine: true };
        const refused = { status: 409, cause: 'type_mismatch', inQuarantine: false };
        expect({
          photo: await send('photo', 'image/png', signedBody('image/png', 1500, 71)),
          clip: await send('clip', 'video/mp4', signedBody('video/mp4', 1500, 72)),
          voice: await send('voice_prompt', 'audio/ogg', signedBody('audio/ogg', 1500, 73)),
          pngAsJpeg: await send('photo', 'image/jpeg', signedBody('image/png', 1500, 74)),
          oggAsMp4: await send('clip', 'video/mp4', signedBody('audio/ogg', 1500, 75)),
          noSignature: await send('photo', 'image/jpeg', bodyOf(1500, 76)),
        }).toEqual({
          photo: ok,
          clip: ok,
          voice: ok,
          pngAsJpeg: refused,
          oggAsMp4: refused,
          noSignature: refused,
        });
      });

      test('evidence at the owner values (14 Dec 2026): JPEG, PNG, HEIC and PDF complete; a file not starting like its type is refused and discarded', async () => {
        const member = await newMember({ consent: false });
        const send = async (mime: string, body: ReturnType<typeof bodyOf>) => {
          const { res } = await askUrl(member, { kind: 'evidence', mime_type: mime }, body);
          expect(res.status).toBe(200);
          const grant = (await res.json()) as Grant;
          expect((await put(grant, body)).status).toBe(200);
          const done = await call(member, 'POST', `/v1/media/${grant.media_id}/complete`);
          return {
            status: done.status,
            cause: done.status === 200 ? null : (await json(done)).cause,
            asset: (await assetRow(grant.media_id)).status,
            // A refused upload is discarded from quarantine, as a size or hash mismatch is.
            // P-1055 (TRX-831): evidence is keyed under its own prefix, `e/<user>/<media>`.
            inQuarantine: local.objects.has(`${QUARANTINE}/e/${member}/${grant.media_id}`),
            key: (await assetRow(grant.media_id)).storage_key,
          };
        };
        const seen: Record<string, unknown> = {};
        for (const [index, mime] of [
          'image/jpeg',
          'image/png',
          'image/heic',
          'application/pdf',
        ].entries()) {
          seen[mime] = await send(mime, signedBody(mime, 2000, 40 + index));
        }
        // A PDF sent as a JPEG, and a JPEG sent as a PDF.
        seen.pdfAsJpeg = await send('image/jpeg', signedBody('application/pdf', 2000, 50));
        seen.jpegAsPdf = await send('application/pdf', signedBody('image/jpeg', 2000, 51));
        const ok = {
          status: 200,
          cause: null,
          asset: 'processing',
          inQuarantine: true,
          key: expect.stringMatching(new RegExp(`^e/${member}/`)),
        };
        const refused = {
          status: 409,
          cause: 'type_mismatch',
          asset: 'quarantine',
          inQuarantine: false,
          key: expect.stringMatching(new RegExp(`^e/${member}/`)),
        };
        expect(seen).toEqual({
          'image/jpeg': ok,
          'image/png': ok,
          'image/heic': ok,
          'application/pdf': ok,
          pdfAsJpeg: refused,
          jpegAsPdf: refused,
        });
      });

      test('P-0803: voice_intro, chat_voice and chat_image upload under the limits 0228 mirrors (voice prompt, photo), with no consent and no slot; cleared, 503', async () => {
        const member = await newMember({ consent: false });
        const [limits] = await admin.db.execute<{ types: string; sizes: string }>(sql`
          SELECT (SELECT value::text FROM remote_config WHERE key = 'media.upload.mime_types') AS types,
                 (SELECT value::text FROM remote_config WHERE key = 'media.upload.max_bytes') AS sizes`);
        const types = JSON.parse(limits!.types) as Record<string, unknown>;
        const sizes = JSON.parse(limits!.sizes) as Record<string, unknown>;
        expect([types.voice_intro, types.chat_voice, types.chat_image]).toEqual([
          types.voice_prompt,
          types.voice_prompt,
          types.photo,
        ]);
        expect([sizes.voice_intro, sizes.chat_voice, sizes.chat_image]).toEqual([
          sizes.voice_prompt,
          sizes.voice_prompt,
          sizes.photo,
        ]);
        const ids: string[] = [];
        for (const kind of ['voice_intro', 'chat_voice', 'chat_image'])
          ids.push(await upload(member, kind));
        for (const id of ids) expect((await assetRow(id)).status).toBe('processing');
        expect(await slotsOf(member)).toEqual([]);
        // Over the mirrored size: 413. Cleared: 503 for that kind alone.
        const tooLarge = await askUrl(
          member,
          {
            kind: 'voice_intro',
            mime_type: 'audio/ogg',
            bytes: (sizes.voice_prompt as number) + 1,
          },
          signedBody('audio/ogg', 1000, 41),
        );
        expect(tooLarge.res.status).toBe(413);
        const cleared = await withRemoteConfigForTest(
          {
            'media.upload.mime_types': { ...types, chat_image: null },
            'media.upload.max_bytes': { ...sizes, chat_image: null },
          },
          async () => ({
            image: (
              await askUrl(
                member,
                { kind: 'chat_image', mime_type: 'image/jpeg' },
                signedBody('image/jpeg', 1000, 42),
              )
            ).res.status,
            photo: (
              await askUrl(
                member,
                { kind: 'photo', mime_type: 'image/jpeg' },
                signedBody('image/jpeg', 1000, 43),
              )
            ).res.status,
          }),
        );
        expect(cleared).toEqual({ image: 503, photo: 200 });
      });

      test('a voice prompt moves to processing with no slot', async () => {
        const member = await newMember();
        const id = await upload(member, 'voice_prompt');
        expect((await assetRow(id)).status).toBe('processing');
        expect(await slotsOf(member)).toEqual([]);
        expect(enqueued).toEqual([`media.process:${id}`]);
      });

      test('no object, another size, another type or another hash is 409 upload_mismatch; the asset stays', async () => {
        const member = await newMember();
        const cases: [string, (grant: Grant, body: Uint8Array) => Promise<void>][] = [
          ['missing', async () => {}],
          [
            'size_mismatch',
            async (grant) => {
              local.seed(QUARANTINE, `u/${member}/${grant.media_id}`, bodyOf(999), 'image/jpeg');
            },
          ],
          [
            'type_mismatch',
            async (grant, body) => {
              local.seed(QUARANTINE, `u/${member}/${grant.media_id}`, body, 'image/png');
            },
          ],
          [
            'hash_mismatch',
            async (grant, body) => {
              // Same size and type, other bytes, through the real presigned URL: the URL does not
              // sign the content, so only complete can tell.
              const other = body.map((byte) => (byte + 1) % 256);
              expect((await put(grant, other)).status).toBe(200);
            },
          ],
        ];
        for (const [cause, arrange] of cases) {
          const body = signedBody('image/jpeg', 1000, cause.length + 30);
          const grant = (await (await askUrl(member, {}, body)).res.json()) as Grant;
          await arrange(grant, body);
          const res = await call(member, 'POST', `/v1/media/${grant.media_id}/complete`);
          expect({ cause, status: res.status }).toEqual({ cause, status: 409 });
          expect(await json(res)).toMatchObject({ reason: 'upload_mismatch', cause });
          expect((await assetRow(grant.media_id)).status).toBe('quarantine');
          // A wrong object is dropped, so the member can upload again to a fresh URL.
          expect(local.objects.has(`${QUARANTINE}/u/${member}/${grant.media_id}`)).toBe(false);
        }
        expect(enqueued).toEqual([]);
        expect(await slotsOf(member)).toEqual([]);
      });

      test("another member's upload, or an id that is no upload, is 404", async () => {
        const owner = await newMember();
        const other = await newMember();
        const grant = (await (await askUrl(owner)).res.json()) as Grant;
        for (const id of [grant.media_id, crypto.randomUUID()]) {
          const res = await call(other, 'POST', `/v1/media/${id}/complete`);
          expect(res.status).toBe(404);
        }
        expect((await call(other, 'POST', '/v1/media/not-a-uuid/complete')).status).toBe(422);
      });
    });

    /** A member with three active photos (the first main) and one clip. */
    const gallery = async () => {
      const member = await newMember({ role: 'CLASSIC' });
      const p1 = await upload(member, 'photo', 41);
      const p2 = await upload(member, 'photo', 42);
      const p3 = await upload(member, 'photo', 43);
      const c1 = await upload(member, 'clip', 44);
      for (const id of [p1, p2, p3, c1]) await activate(id);
      await makeMain(p1);
      return { member, p1, p2, p3, c1 };
    };

    describe('PATCH /v1/me/media/order (rule 11)', () => {
      test('rewrites the positions per kind, the main photo first', async () => {
        const { member, p1, p2, p3, c1 } = await gallery();
        const res = await call(member, 'PATCH', '/v1/me/media/order', { order: [c1, p1, p3, p2] });
        expect(res.status).toBe(200);
        // Slots carry short-lived signed URLs (P-0407): the media answers are never cached.
        expect(res.headers.get('cache-control')).toBe('no-store');
        // By position; a photo and a clip at the same position may come in either order.
        const media = (await json(res)).media as { media_id: string; kind: string }[];
        expect(media.filter((m) => m.kind === 'photo').map((m) => m.media_id)).toEqual([
          p1,
          p3,
          p2,
        ]);
        expect(media.filter((m) => m.kind === 'clip').map((m) => m.media_id)).toEqual([c1]);
        expect(await slotsOf(member)).toEqual([
          { media_id: c1, kind: 'clip', position: 1, is_main: false },
          { media_id: p1, kind: 'photo', position: 1, is_main: true },
          { media_id: p3, kind: 'photo', position: 2, is_main: false },
          { media_id: p2, kind: 'photo', position: 3, is_main: false },
        ]);
      });

      test('another photo first while a main exists is 409 main_photo_required', async () => {
        const { member, p1, p2, p3, c1 } = await gallery();
        const res = await call(member, 'PATCH', '/v1/me/media/order', { order: [p2, p1, p3, c1] });
        expect(res.status).toBe(409);
        expect((await json(res)).reason).toBe('main_photo_required');
      });

      // The slots of a kind are taken out and put back on every rewrite (reorder, delete, restore,
      // main): what a row carries must come back with it. A moderation-hidden photo that lost its
      // `hidden_reason` would be shown again (review of #385).
      test('a hidden slot keeps hidden_reason and hidden_until through a reorder and a sibling delete', async () => {
        const { member, p1, p2, p3, c1 } = await gallery();
        const until = '2026-12-20T09:00:00.000Z';
        await admin.db.execute(sql`
        UPDATE profile_media SET hidden_reason = 'moderation', hidden_until = ${until}::timestamptz
         WHERE media_id = ${p3}::uuid`);
        const hiddenOf = async () => {
          const [row] = await admin.db.execute<{
            hidden_reason: string | null;
            hidden_until: unknown;
          }>(
            sql`SELECT hidden_reason, hidden_until FROM profile_media WHERE media_id = ${p3}::uuid`,
          );
          return {
            hidden_reason: row?.hidden_reason ?? null,
            hidden_until: row?.hidden_until
              ? new Date(row.hidden_until as string).toISOString()
              : null,
          };
        };
        const hidden = { hidden_reason: 'moderation', hidden_until: until };

        const reordered = await call(member, 'PATCH', '/v1/me/media/order', {
          order: [p1, p3, p2, c1],
        });
        expect(reordered.status).toBe(200);
        expect(await hiddenOf()).toEqual(hidden);

        expect((await call(member, 'DELETE', `/v1/me/media/${p2}`)).status).toBe(200);
        expect(await hiddenOf()).toEqual(hidden);
        expect((await slotsOf(member)).filter((s) => s.kind === 'photo')).toEqual([
          { media_id: p1, kind: 'photo', position: 1, is_main: true },
          { media_id: p3, kind: 'photo', position: 2, is_main: false },
        ]);
      });

      // Migration 0086 (TRX-259): the rewrite runs in reorder_profile_media(), which reads each
      // row's hide from the stored row; the member role cannot write a slot itself.
      test('a plan, upgrade or member hide survives a reorder and a main change', async () => {
        const { member, p1, p2, p3, c1 } = await gallery();
        const p4 = await upload(member, 'photo', 46);
        await activate(p4);
        const until = '2027-03-01T00:00:00.000Z';
        await admin.db.execute(sql`
        UPDATE profile_media
           SET hidden_reason = CASE media_id WHEN ${p2}::uuid THEN 'plan_lapsed'
                                             WHEN ${p3}::uuid THEN 'pending_upgrade'
                                             ELSE 'member' END,
               hidden_until = CASE media_id WHEN ${p2}::uuid THEN ${until}::timestamptz END
         WHERE media_id IN (${p2}::uuid, ${p3}::uuid, ${c1}::uuid)`);
        const hides = async () =>
          Object.fromEntries(
            (
              await admin.db.execute<{ id: string; reason: string | null; until: unknown }>(sql`
              SELECT media_id::text AS id, hidden_reason AS reason, hidden_until AS until
                FROM profile_media WHERE user_id = ${member}::uuid`)
            ).map((row) => [
              row.id,
              [row.reason, row.until ? new Date(row.until as string).toISOString() : null],
            ]),
          );
        const expected = {
          [p1]: [null, null],
          [p2]: ['plan_lapsed', until],
          [p3]: ['pending_upgrade', null],
          [p4]: [null, null],
          [c1]: ['member', null],
        };
        const reordered = await call(member, 'PATCH', '/v1/me/media/order', {
          order: [p1, p3, p4, p2, c1],
        });
        expect(reordered.status).toBe(200);
        expect(await hides()).toEqual(expected);
        expect((await call(member, 'PUT', '/v1/me/media/main', { media_id: p4 })).status).toBe(200);
        expect(await hides()).toEqual(expected);
        expect(
          (await slotsOf(member)).filter((s) => s.kind === 'photo').map((s) => s.media_id),
        ).toEqual([p4, p3, p1, p2]);
      });

      test('a photo hidden by moderation, deleted and restored, comes back hidden', async () => {
        const { member, p3 } = await gallery();
        await admin.db.execute(sql`
        UPDATE media_assets SET status = 'hidden' WHERE id = ${p3}::uuid`);
        await admin.db.execute(sql`
        UPDATE profile_media SET hidden_reason = 'moderation' WHERE media_id = ${p3}::uuid`);
        expect((await call(member, 'DELETE', `/v1/me/media/${p3}`)).status).toBe(200);
        expect((await call(member, 'POST', `/v1/me/media/${p3}/restore`)).status).toBe(200);
        const [row] = await admin.db.execute<{ reason: string | null; position: number }>(sql`
        SELECT hidden_reason AS reason, position FROM profile_media WHERE media_id = ${p3}::uuid`);
        expect({ reason: row?.reason, position: Number(row?.position) }).toEqual({
          reason: 'moderation',
          position: 3,
        });
      });

      test('a plan hide comes back on restore; past its deletion date the restore is 409 media_not_ready', async () => {
        const { member, p2, p3 } = await gallery();
        const until = '2099-03-01T00:00:00.000Z';
        await admin.db.execute(sql`
        UPDATE profile_media
           SET hidden_reason = 'plan_lapsed',
               hidden_until = CASE media_id WHEN ${p2}::uuid THEN ${until}::timestamptz
                                            ELSE '2020-03-01T00:00:00Z'::timestamptz END
         WHERE media_id IN (${p2}::uuid, ${p3}::uuid)`);
        expect((await call(member, 'DELETE', `/v1/me/media/${p2}`)).status).toBe(200);
        expect((await call(member, 'DELETE', `/v1/me/media/${p3}`)).status).toBe(200);
        expect((await call(member, 'POST', `/v1/me/media/${p2}/restore`)).status).toBe(200);
        const refused = await call(member, 'POST', `/v1/me/media/${p3}/restore`);
        expect(refused.status).toBe(409);
        expect((await json(refused)).reason).toBe('media_not_ready');
        const rows = await admin.db.execute<{ id: string; reason: string | null; until: unknown }>(
          sql`
          SELECT media_id::text AS id, hidden_reason AS reason, hidden_until AS until
            FROM profile_media WHERE media_id IN (${p2}::uuid, ${p3}::uuid)`,
        );
        expect(
          rows.map((row) => [
            row.id,
            row.reason,
            row.until ? new Date(row.until as string).toISOString() : null,
          ]),
        ).toEqual([[p2, 'plan_lapsed', until]]);
      });

      test('a list that is not exactly the slots is 422', async () => {
        const { member, p1, p2, p3, c1 } = await gallery();
        for (const order of [
          [p1, p2, p3],
          [p1, p2, p3, c1, crypto.randomUUID()],
          [p1, p1, p3, c1],
        ]) {
          expect((await call(member, 'PATCH', '/v1/me/media/order', { order })).status).toBe(422);
        }
      });
    });

    describe('PUT /v1/me/media/main (rule 11)', () => {
      test('the photo takes slot 1 as main; the old main takes its place', async () => {
        const { member, p1, p2, p3 } = await gallery();
        const res = await call(member, 'PUT', '/v1/me/media/main', { media_id: p3 });
        expect(res.status).toBe(200);
        expect((await slotsOf(member)).filter((s) => s.kind === 'photo')).toEqual([
          { media_id: p3, kind: 'photo', position: 1, is_main: true },
          { media_id: p2, kind: 'photo', position: 2, is_main: false },
          { media_id: p1, kind: 'photo', position: 3, is_main: false },
        ]);
        // Already main: nothing changes.
        expect((await call(member, 'PUT', '/v1/me/media/main', { media_id: p3 })).status).toBe(200);
      });

      test('a photo not active, a clip, or a hidden photo is 409 media_not_ready; another member’s is 404', async () => {
        const { member, p2, c1 } = await gallery();
        const checking = await upload(member, 'photo', 45);
        await admin.db.execute(sql`
        UPDATE profile_media SET hidden_reason = 'member' WHERE media_id = ${p2}::uuid`);
        for (const id of [checking, c1, p2]) {
          const res = await call(member, 'PUT', '/v1/me/media/main', { media_id: id });
          expect({ id, status: res.status }).toEqual({ id, status: 409 });
          expect((await json(res)).reason).toBe('media_not_ready');
        }
        const stranger = await newMember();
        expect((await call(stranger, 'PUT', '/v1/me/media/main', { media_id: c1 })).status).toBe(
          404,
        );
      });
    });

    describe('DELETE /v1/me/media/{id} and restore (rules 11, 12)', () => {
      test('the main photo cannot be deleted, even with other active photos', async () => {
        const { member, p1 } = await gallery();
        const res = await call(member, 'DELETE', `/v1/me/media/${p1}`);
        expect(res.status).toBe(409);
        expect((await json(res)).reason).toBe('main_photo_required');
        expect((await assetRow(p1)).deleted_at).toBeNull();
      });

      test('delete soft-deletes, closes the positions up and answers the undo window; again, the same', async () => {
        const { member, p1, p2, p3 } = await gallery();
        const res = await call(member, 'DELETE', `/v1/me/media/${p2}`);
        expect(res.status).toBe(200);
        const undo = new Date(START.getTime() + 10_000).toISOString();
        expect(await json(res)).toEqual({ undo_until: undo });
        const row = await assetRow(p2);
        expect(new Date(row.deleted_at as string).toISOString()).toBe(START.toISOString());
        expect(new Date(row.purge_after as string).toISOString()).toBe(
          new Date(START.getTime() + 30 * 86_400_000).toISOString(),
        );
        expect((await slotsOf(member)).filter((s) => s.kind === 'photo')).toEqual([
          { media_id: p1, kind: 'photo', position: 1, is_main: true },
          { media_id: p3, kind: 'photo', position: 2, is_main: false },
        ]);
        clock = new Date(START.getTime() + 3000);
        expect(await json(await call(member, 'DELETE', `/v1/me/media/${p2}`))).toEqual({
          undo_until: undo,
        });
        expect((await call(await newMember(), 'DELETE', `/v1/me/media/${p3}`)).status).toBe(404);
      });

      test("restore: another member's deleted photo, or an unknown id, is 404 and stays deleted; the owner's restores (P-1020)", async () => {
        const { member, p2 } = await gallery();
        await call(member, 'DELETE', `/v1/me/media/${p2}`);
        clock = new Date(START.getTime() + 1000);
        const other = await newMember({ role: 'CLASSIC' });
        for (const id of [p2, crypto.randomUUID()]) {
          expect((await call(other, 'POST', `/v1/me/media/${id}/restore`)).status).toBe(404);
        }
        expect((await assetRow(p2)).deleted_at).not.toBeNull();
        // The positive control: the owner restores it.
        expect((await call(member, 'POST', `/v1/me/media/${p2}/restore`)).status).toBe(200);
        expect((await assetRow(p2)).deleted_at).toBeNull();
      });

      test('restore inside the window puts the slot back at the end of its kind', async () => {
        const { member, p1, p2, p3 } = await gallery();
        await call(member, 'DELETE', `/v1/me/media/${p2}`);
        clock = new Date(START.getTime() + 9_999);
        const res = await call(member, 'POST', `/v1/me/media/${p2}/restore`);
        expect(res.status).toBe(200);
        expect(await json(res)).toMatchObject({
          media_id: p2,
          slot: { media_id: p2, kind: 'photo', position: 3, is_main: false, status: 'active' },
        });
        expect(await assetRow(p2)).toMatchObject({ deleted_at: null, purge_after: null });
        expect(
          (await slotsOf(member)).filter((s) => s.kind === 'photo').map((s) => s.media_id),
        ).toEqual([p1, p3, p2]);
        // Restoring what is not deleted answers its slot.
        expect(await json(await call(member, 'POST', `/v1/me/media/${p2}/restore`))).toMatchObject({
          slot: { position: 3 },
        });
      });

      test('restore after the window is 410 window_closed', async () => {
        const { member, c1 } = await gallery();
        await call(member, 'DELETE', `/v1/me/media/${c1}`);
        clock = new Date(START.getTime() + 10_000);
        const res = await call(member, 'POST', `/v1/me/media/${c1}/restore`);
        expect(res.status).toBe(410);
        expect((await json(res)).reason).toBe('window_closed');
        expect((await assetRow(c1)).deleted_at).not.toBeNull();
      });

      test('restore checks the cap again: 403 entitlement when the place was taken', async () => {
        const member = await newMember({ role: 'ACTIVE' }); // 1 clip
        const c1 = await upload(member, 'clip', 51);
        await call(member, 'DELETE', `/v1/me/media/${c1}`);
        await upload(member, 'clip', 52);
        const res = await call(member, 'POST', `/v1/me/media/${c1}/restore`);
        expect(res.status).toBe(403);
        expect(await json(res)).toMatchObject({
          reason: 'entitlement',
          entitlement: 'media.clips_max',
        });
      });

      test('an upload never completed is restored without a slot', async () => {
        const member = await newMember();
        const grant = (await (await askUrl(member)).res.json()) as Grant;
        await call(member, 'DELETE', `/v1/me/media/${grant.media_id}`);
        expect(
          await json(await call(member, 'POST', `/v1/me/media/${grant.media_id}/restore`)),
        ).toEqual({
          media_id: grant.media_id,
          slot: null,
        });
      });

      test('a voice prompt is no profile media: delete and restore are 404', async () => {
        const member = await newMember();
        const voice = await upload(member, 'voice_prompt');
        expect((await call(member, 'DELETE', `/v1/me/media/${voice}`)).status).toBe(404);
        expect((await call(member, 'POST', `/v1/me/media/${voice}/restore`)).status).toBe(404);
      });
    });

    describe('POST /v1/media/{id}/review-request (rule 10)', () => {
      test('a mismatch opens one face_mismatch_review case; a second request is 409 already_requested', async () => {
        const member = await newMember({ country: 'NG' });
        const grant = (await (await askUrl(member)).res.json()) as Grant;
        await admin.db.execute(sql`
        UPDATE media_assets SET status = 'processing', face_match = 'no_match'
         WHERE id = ${grant.media_id}::uuid`);
        const res = await call(member, 'POST', `/v1/media/${grant.media_id}/review-request`);
        expect(res.status).toBe(200);
        const { case_id } = await json(res);
        const [row] = await admin.db.execute<Record<string, unknown>>(sql`
        SELECT kind::text AS kind, source_table, source_id::text AS source_id,
               subject_user_id::text AS subject, country, priority, status::text AS status,
               sla_due_at
          FROM moderation_cases WHERE id = ${case_id}::uuid`);
        expect(row).toMatchObject({
          kind: 'face_mismatch_review',
          source_table: 'media_assets',
          source_id: grant.media_id,
          subject: member,
          country: 'NG',
          priority: 3,
          status: 'queued',
        });
        expect(new Date(row!.sla_due_at as string).toISOString()).toBe(
          new Date(START.getTime() + 24 * 3_600_000).toISOString(),
        );
        expect((await assetRow(grant.media_id)).face_match).toBe('manual_review');
        const again = await call(member, 'POST', `/v1/media/${grant.media_id}/review-request`);
        expect(again.status).toBe(409);
        expect((await json(again)).reason).toBe('already_requested');
        // A decided case is never queued again, even when the face match is back at no_match.
        await admin.db.execute(sql`
        UPDATE moderation_cases SET status = 'closed' WHERE id = ${case_id as string}::uuid`);
        await admin.db.execute(sql`
        UPDATE media_assets SET face_match = 'no_match' WHERE id = ${grant.media_id}::uuid`);
        const closed = await call(member, 'POST', `/v1/media/${grant.media_id}/review-request`);
        expect((await json(closed)).reason).toBe('already_requested');
      });

      test('media that matched or is still pending is 409 illegal_state; another member’s is 404', async () => {
        const member = await newMember();
        const grant = (await (await askUrl(member)).res.json()) as Grant;
        const res = await call(member, 'POST', `/v1/media/${grant.media_id}/review-request`);
        expect(res.status).toBe(409);
        expect(await json(res)).toMatchObject({
          reason: 'illegal_state',
          cause: 'no_face_mismatch',
        });
        const stranger = await newMember();
        expect(
          (await call(stranger, 'POST', `/v1/media/${grant.media_id}/review-request`)).status,
        ).toBe(404);
      });
    });

    test('quarantine is never served: no read or later write names a key, the bucket or a signed URL', async () => {
      const { member, p1, p2, c1 } = await gallery();
      await upload(member, 'photo', 61); // processing, slotted
      await askUrl(member, {}, bodyOf(10, 62)); // open upload
      const answers: unknown[] = [await readOwn(member)];
      answers.push(
        await json(
          await call(member, 'PATCH', '/v1/me/media/order', {
            order: (await slotsOf(member))
              .filter((s) => s.kind === 'clip')
              .map((s) => s.media_id)
              .concat(
                (await slotsOf(member)).filter((s) => s.kind === 'photo').map((s) => s.media_id),
              ),
          }),
        ),
      );
      answers.push(await json(await call(member, 'PUT', '/v1/me/media/main', { media_id: p1 })));
      answers.push(await json(await call(member, 'DELETE', `/v1/me/media/${p2}`)));
      answers.push(await json(await call(member, 'POST', `/v1/me/media/${p2}/restore`)));
      answers.push(await json(await call(member, 'POST', `/v1/media/${c1}/complete`)));
      const text = JSON.stringify(answers);
      expect(text).toContain(p1); // the walk did see the media
      for (const leak of [
        `u/${member}`,
        QUARANTINE,
        new URL(local.endpoint).host,
        'X-Amz-',
        'storage_key',
        'sha256',
      ]) {
        expect({ leak, found: text.includes(leak) }).toEqual({ leak, found: false });
      }
    });
  },
);
