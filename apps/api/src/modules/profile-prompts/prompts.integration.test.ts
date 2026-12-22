import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { generateKeyPairSync } from 'node:crypto';
import { createMemberGuards, createRedisSessionDenyList } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { postgresAccountStatus } from '../member-identity/infrastructure/account-status';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from '../member-identity/infrastructure/token-access';
import {
  createSessionTokens,
  type SessionTokens,
  type TokenPair,
} from '../member-identity/infrastructure/token-sessions';
import { variantCardPhotoSigner } from '../discovery/infrastructure/card-ports';
import { createVariantSigner } from '../member-profile/infrastructure/variant-signer';
import { createPromptsModule } from './index';
import { signOwnVoice } from './infrastructure/prompt-store';
import type { PlatformConfig } from '../platform-config/application/platform-config';
import { mountPromptRoutes } from './http/prompt-routes';

// PM8 · Your prompts on PostgreSQL (MOD-04-API-03; rules 13–15; TRX-203): the catalogue, a slot
// written, replaced, removed and restored, the contact filter, and voice answers from the member's
// own ready upload. Members and uploads made here are removed afterwards.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl || !redisUrl)(
  'the prompt routes on PostgreSQL (MOD-04-API-03)',
  () => {
    let database: Database;
    let admin: Database;
    let redis: RedisClient;
    let tokens: SessionTokens;
    let app: ReturnType<typeof createRouter>;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const keys = accessTokenKeysFromEnv({
      JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    })!;
    const access = createAccessTokens(keys, accessTokenIssuer('local'));
    const changed: string[] = [];
    // P-0806: the real variant signer over a stand-in for the bucket; no storage is touched.
    const signer = createVariantSigner({
      storage: {
        presignDownload: ({ key }, options) => ({
          url: `https://variants.example.test/${key}`,
          expiresAt: new Date(Date.now() + (options?.expiresInSeconds ?? 0) * 1000),
        }),
      },
      ttlSeconds: () => Promise.resolve(600),
    });
    const configAsked: [string, unknown][] = [];

    const call = (pair: TokenPair, method: string, path: string, body?: unknown) =>
      app.request(`/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${pair.accessToken}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

    let n = 0;
    /** A signed-in member. */
    const member = async () => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, status, onboarding_step)
        VALUES (${`prompts.${run}.${n}@example.test`}, 'Synthetic', 'active', 10)
        RETURNING id::text AS id`);
      const id = row!.id;
      const pair = await withMemberTx(database, id, (tx) =>
        tokens.startSession(tx, {
          clientKind: 'app',
          memberId: id,
          authMethod: 'password',
          deviceId: null,
          ip: '192.0.2.10',
          city: 'Lagos',
        }),
      );
      return { id, pair };
    };
    /** An upload of the member's, as the media pipeline would leave it. */
    const upload = async (
      userId: string,
      over: {
        kind?: string;
        status?: string;
        durationMs?: number | null;
        processed?: boolean;
      } = {},
    ) => {
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status)
        VALUES (${userId}::uuid, ${over.kind ?? 'voice_prompt'}::media_kind_t,
                ${`test/${run}/${crypto.randomUUID()}`}, 'audio/aac', 2048,
                ${over.durationMs === undefined ? 12000 : over.durationMs},
                ${over.status ?? 'active'}::media_status_t)
        RETURNING id::text AS id`);
      // Processed (P-0806): its rendition, as `media.process` lays it out.
      if (over.processed)
        await admin.db.execute(sql`
          UPDATE media_assets SET variants = ${JSON.stringify({
            review: { key: `u/${userId}/${row!.id}/review.m4a`, mime: 'audio/mp4', bytes: 2048 },
          })}::jsonb WHERE id = ${row!.id}::uuid`);
      return row!.id;
    };
    const promptId = async (key: string) => {
      const [row] = await admin.db.execute<{ id: number }>(
        sql`SELECT id FROM prompts WHERE key = ${key}`,
      );
      return row!.id;
    };
    const fieldCodes = async (res: Response) =>
      ((await json(res)).errors as { path: string; code: string }[]).map((e) => [e.path, e.code]);

    beforeAll(async () => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
      redis = new RedisClient(redisUrl!);
      tokens = createSessionTokens({ database, redis, access });
      const guards = createMemberGuards({
        tokens: access,
        denyList: createRedisSessionDenyList(redis),
        recentAuth: { isRecent: () => Promise.resolve(false) },
        accountStatus: postgresAccountStatus(database),
      });
      // The module as main.ts builds it: the config stub answers every key with its default.
      const prompts = createPromptsModule({
        database,
        config: {
          remoteConfig: {
            getOr: (key: string, fallback: unknown) => {
              configAsked.push([key, fallback]);
              return Promise.resolve(fallback);
            },
          },
        } as unknown as PlatformConfig,
        logger: createLogger('error'),
        signer,
        onProfileChanged: (id) => {
          changed.push(id);
          return Promise.resolve();
        },
      });
      app = createRouter();
      app.use('*', requestContext(createLogger('error')));
      app.onError(errorHandler);
      app.notFound(notFoundHandler);
      const v1 = createRouter().basePath('/v1') as Router;
      mountPromptRoutes(v1, { guards, prompts });
      app.route('/', v1);
    });

    afterAll(async () => {
      await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`prompts.${run}.%`}`);
      redis.close();
      await database.close();
      await admin.close();
    });

    test('the catalogue: active prompts in their order, each with its words key', async () => {
      const { pair } = await member();
      const body = await json(await call(pair, 'GET', '/prompts'));
      const items = body.items as { key: string; text_key: string; sort: number }[];
      expect(items.length).toBeGreaterThanOrEqual(7);
      expect(items.map((item) => item.sort)).toEqual(
        [...items.map((item) => item.sort)].sort((a, b) => a - b),
      );
      expect(items.find((item) => item.key === 'win_me_over')).toMatchObject({
        text_key: 'prompt.win_me_over',
        allows_text: true,
        allows_voice: true,
      });
    });

    test('a text answer fills a slot, can be replaced, and is counted (rule 14)', async () => {
      const { id, pair } = await member();
      const first = await promptId('win_me_over');
      const second = await promptId('weekends');
      expect(await json(await call(pair, 'GET', '/me/prompts'))).toEqual({
        items: [],
        answered: 0,
        voice: 0,
      });
      const put = await call(pair, 'PUT', '/me/prompts/2', {
        prompt_id: first,
        kind: 'text',
        text: '  Jollof on a Sunday  ',
      });
      expect(put.status).toBe(200);
      expect(await json(put)).toMatchObject({
        position: 2,
        prompt_id: first,
        kind: 'text',
        text: 'Jollof on a Sunday',
        media_id: null,
        moderation_status: 'pending',
      });
      expect(changed).toContain(id);
      // The same slot with another prompt replaces the answer.
      const replaced = await json(
        await call(pair, 'PUT', '/me/prompts/2', {
          prompt_id: second,
          kind: 'text',
          text: 'Beach',
        }),
      );
      expect(replaced).toMatchObject({ position: 2, prompt_id: second, text: 'Beach' });
      const mine = await json(await call(pair, 'GET', '/me/prompts'));
      expect(mine).toMatchObject({ answered: 1, voice: 0 });
      expect((mine.items as unknown[]).length).toBe(1);
    });

    test('one prompt per member: the same prompt in another slot is 409', async () => {
      const { pair } = await member();
      const prompt = await promptId('green_flag');
      await call(pair, 'PUT', '/me/prompts/1', { prompt_id: prompt, kind: 'text', text: 'Kind' });
      const again = await call(pair, 'PUT', '/me/prompts/3', {
        prompt_id: prompt,
        kind: 'text',
        text: 'Kind again',
      });
      expect(again.status).toBe(409);
      expect((await json(again)).type).toContain('prompt_already_used');
    });

    test('contact details are refused and the hit recorded; the text and slot are bounded', async () => {
      const { id, pair } = await member();
      const prompt = await promptId('two_truths');
      const phone = await call(pair, 'PUT', '/me/prompts/1', {
        prompt_id: prompt,
        kind: 'text',
        text: 'Call me on 0803 123 4567',
      });
      expect(phone.status).toBe(422);
      expect(await fieldCodes(phone)).toEqual([['text', 'contact_details']]);
      const [hit] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM abuse_rule_hits
         WHERE user_id = ${id}::uuid AND surface = 'prompt_text'`);
      expect(hit!.n).toBe(1);
      for (const body of [
        { prompt_id: prompt, kind: 'text', text: 'x'.repeat(151) },
        { prompt_id: prompt, kind: 'text', text: '   ' },
        { prompt_id: prompt, kind: 'text', media_id: crypto.randomUUID() },
        { prompt_id: 32000, kind: 'text', text: 'Hello' },
      ]) {
        expect((await call(pair, 'PUT', '/me/prompts/1', body)).status).toBe(422);
      }
      expect(
        (await call(pair, 'PUT', '/me/prompts/4', { prompt_id: prompt, kind: 'text', text: 'Hi' }))
          .status,
      ).toBe(422);
      expect((await json(await call(pair, 'GET', '/me/prompts'))).answered).toBe(0);
    });

    test("a voice answer is the member's own ready voice_prompt upload (rules 13, 15)", async () => {
      const { id, pair } = await member();
      const other = await member();
      const prompt = await promptId('perfect_sunday');
      const voice = (mediaId: string) =>
        call(pair, 'PUT', '/me/prompts/3', { prompt_id: prompt, kind: 'voice', media_id: mediaId });
      // Not an upload of theirs, or not a voice prompt: 422.
      expect((await voice(await upload(other.id))).status).toBe(422);
      expect((await voice(await upload(id, { kind: 'voice_intro' }))).status).toBe(422);
      expect((await voice(crypto.randomUUID())).status).toBe(422);
      // Still being processed: 409.
      const waiting = await voice(await upload(id, { status: 'processing' }));
      expect(waiting.status).toBe(409);
      expect((await json(waiting)).type).toContain('media_not_ready');
      // Ready: the answer takes the upload's length.
      const ready = await upload(id, { durationMs: 15500 });
      const answer = await voice(ready);
      expect(answer.status).toBe(200);
      expect(await json(answer)).toMatchObject({
        position: 3,
        kind: 'voice',
        text: null,
        media_id: ready,
        voice_duration_ms: 15500,
      });
      expect(await json(await call(pair, 'GET', '/me/prompts'))).toMatchObject({
        answered: 1,
        voice: 1,
      });
    });

    // P-0633 (MOD-04 gate, rule 15): voice prompts are open to every plan, the lowest included.
    test('rule 15: a BASIC member records a voice prompt', async () => {
      const { id, pair } = await member();
      await admin.db.execute(sql`UPDATE users SET role = 'BASIC' WHERE id = ${id}::uuid`);
      const media = await upload(id);
      const res = await call(pair, 'PUT', '/me/prompts/1', {
        prompt_id: await promptId('perfect_sunday'),
        kind: 'voice',
        media_id: media,
      });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ kind: 'voice', media_id: media });
    });

    test('remove gives an undo window; restore brings the answer back within it', async () => {
      const { pair } = await member();
      const prompt = await promptId('get_along_if');
      await call(pair, 'PUT', '/me/prompts/1', { prompt_id: prompt, kind: 'text', text: 'Jokes' });
      const before = Date.now();
      const removed = await call(pair, 'DELETE', '/me/prompts/1');
      expect(removed.status).toBe(200);
      const undoUntil = new Date((await json(removed)).undo_until as string).getTime();
      expect(undoUntil).toBeGreaterThan(before + 8_000);
      expect(undoUntil).toBeLessThan(Date.now() + 11_000);
      expect((await json(await call(pair, 'GET', '/me/prompts'))).answered).toBe(0);
      const restored = await call(pair, 'POST', '/me/prompts/1/restore');
      expect(restored.status).toBe(200);
      expect(await json(restored)).toMatchObject({ position: 1, text: 'Jokes' });
      expect((await json(await call(pair, 'GET', '/me/prompts'))).answered).toBe(1);
      // Nothing to remove or restore any more: 404.
      expect((await call(pair, 'DELETE', '/me/prompts/2')).status).toBe(404);
      expect((await call(pair, 'POST', '/me/prompts/2/restore')).status).toBe(404);
    });

    test('restore after the window is 410; into a slot answered again is 409; never an admin removal', async () => {
      const { id, pair } = await member();
      const a = await promptId('most_lagos_habit');
      const b = await promptId('weekends');
      await call(pair, 'PUT', '/me/prompts/1', { prompt_id: a, kind: 'text', text: 'Danfo' });
      await call(pair, 'DELETE', '/me/prompts/1');
      await admin.db.execute(sql`
        UPDATE prompt_answers SET undo_until = now() - interval '1 second'
         WHERE user_id = ${id}::uuid AND position = 1`);
      const late = await call(pair, 'POST', '/me/prompts/1/restore');
      expect(late.status).toBe(410);
      expect((await json(late)).type).toContain('window_closed');

      await call(pair, 'PUT', '/me/prompts/2', { prompt_id: a, kind: 'text', text: 'Suya' });
      await call(pair, 'DELETE', '/me/prompts/2');
      await call(pair, 'PUT', '/me/prompts/2', { prompt_id: b, kind: 'text', text: 'Beach' });
      const taken = await call(pair, 'POST', '/me/prompts/2/restore');
      expect(taken.status).toBe(409);
      expect((await json(taken)).type).toContain('slot_taken');

      // A13 removed it: the member cannot undo that.
      await call(pair, 'PUT', '/me/prompts/3', { prompt_id: a, kind: 'text', text: 'Okada' });
      await admin.db.execute(sql`
        UPDATE prompt_answers SET removed_at = now(), removed_by_kind = 'admin',
                                  undo_until = now() + interval '1 minute'
         WHERE user_id = ${id}::uuid AND position = 3 AND removed_at IS NULL`);
      expect((await call(pair, 'POST', '/me/prompts/3/restore')).status).toBe(404);
    });

    test("a removed answer's prompt live in another slot again: restore is 409", async () => {
      const { pair } = await member();
      const a = await promptId('green_flag');
      await call(pair, 'PUT', '/me/prompts/1', { prompt_id: a, kind: 'text', text: 'Kind' });
      await call(pair, 'DELETE', '/me/prompts/1');
      await call(pair, 'PUT', '/me/prompts/2', { prompt_id: a, kind: 'text', text: 'Honest' });
      const undo = await call(pair, 'POST', '/me/prompts/1/restore');
      expect(undo.status).toBe(409);
      expect((await json(undo)).type).toContain('prompt_already_used');
    });

    test('an edited answer that was approved is pending moderation again', async () => {
      const { id, pair } = await member();
      const prompt = await promptId('weekends');
      await call(pair, 'PUT', '/me/prompts/1', { prompt_id: prompt, kind: 'text', text: 'Beach' });
      await admin.db.execute(sql`
        UPDATE prompt_answers SET moderation_status = 'approved'
         WHERE user_id = ${id}::uuid AND position = 1 AND removed_at IS NULL`);
      expect((await json(await call(pair, 'GET', '/me/prompts'))).items).toMatchObject([
        { moderation_status: 'approved' },
      ]);
      const edited = await call(pair, 'PUT', '/me/prompts/1', {
        prompt_id: prompt,
        kind: 'text',
        text: 'Market runs',
      });
      expect(await json(edited)).toMatchObject({
        text: 'Market runs',
        moderation_status: 'pending',
      });
    });

    // P-0806 (GAP-MOD04-52): the member hears their own voice answer, even while it is checked.
    test('their own voice answer carries a signed URL while pending; text and unprocessed do not', async () => {
      const { id, pair } = await member();
      const media = await upload(id, { processed: true });
      const raw = await upload(id);
      const put = await call(pair, 'PUT', '/me/prompts/1', {
        prompt_id: await promptId('perfect_sunday'),
        kind: 'voice',
        media_id: media,
      });
      const url = `https://variants.example.test/u/${id}/${media}/review.m4a`;
      expect(await json(put)).toMatchObject({ moderation_status: 'pending', voice_url: url });
      await call(pair, 'PUT', '/me/prompts/2', {
        prompt_id: await promptId('green_flag'),
        kind: 'voice',
        media_id: raw,
      });
      await call(pair, 'PUT', '/me/prompts/3', {
        prompt_id: await promptId('win_me_over'),
        kind: 'text',
        text: 'Jollof',
      });
      const items = (await json(await call(pair, 'GET', '/me/prompts'))).items as Record<
        string,
        unknown
      >[];
      expect(items.map((item) => [item.position, item.voice_url])).toEqual([
        [1, url],
        [2, null],
        [3, null],
      ]);
      const expires = Date.parse(items[0]!.voice_url_expires_at as string) - Date.now();
      expect(expires).toBeGreaterThan(500_000);
      expect(expires).toBeLessThanOrEqual(600_000);
    });

    test("another member's pending voice answer signs for no one but them", async () => {
      const owner = await member();
      const viewer = await member();
      const media = await upload(owner.id, { processed: true });
      await call(owner.pair, 'PUT', '/me/prompts/1', {
        prompt_id: await promptId('perfect_sunday'),
        kind: 'voice',
        media_id: media,
      });
      // The own-answer signer, run as the viewer: not theirs, so null.
      expect(
        await withMemberTx(database, viewer.id, (tx) => signOwnVoice(tx, signer, viewer.id, media)),
      ).toBeNull();
      // Asked for the owner inside the viewer's transaction: row security hides it, so null.
      expect(
        await withMemberTx(database, viewer.id, (tx) => signOwnVoice(tx, signer, owner.id, media)),
      ).toBeNull();
      // The cards' signer (D4, other members): approved only, so null while it is pending.
      expect(
        await variantCardPhotoSigner(database, signer).sign({ userId: owner.id, mediaId: media }),
      ).toBeNull();
      // The owner's own signer: signed.
      expect(
        await withMemberTx(database, owner.id, (tx) => signOwnVoice(tx, signer, owner.id, media)),
      ).toMatchObject({ url: `https://variants.example.test/u/${owner.id}/${media}/review.m4a` });
    });

    test('two first answers into one empty slot at once: both succeed, one answer stays', async () => {
      const { pair } = await member();
      const [a, b] = [await promptId('win_me_over'), await promptId('green_flag')];
      const answers = await Promise.all([
        call(pair, 'PUT', '/me/prompts/2', { prompt_id: a, kind: 'text', text: 'First' }),
        call(pair, 'PUT', '/me/prompts/2', { prompt_id: b, kind: 'text', text: 'Second' }),
      ]);
      expect(answers.map((res) => res.status)).toEqual([200, 200]);
      const mine = await json(await call(pair, 'GET', '/me/prompts'));
      expect(mine.answered).toBe(1);
    });

    test('the module reads its two limits from config, with the defaults 10 and 20', () => {
      expect(configAsked).toContainEqual(['prompts.remove_undo_seconds', 10]);
      expect(configAsked).toContainEqual(['intro.voice_max_seconds', 20]);
      expect(changed.length).toBeGreaterThan(0);
    });
  },
);
