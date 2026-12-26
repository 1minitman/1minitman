import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { ProblemError } from '../../platform/errors';
import type { AuditContext } from '../admin-access';
import { addressHash } from '../newsletter';
import { DOCUMENT_URL_SECONDS, postgresGrantsStore, postgresOpenStore } from '.';
import { RECIPIENT_COLUMN, TOKEN_COLUMN } from './infrastructure/grants-store';

// MOD-15-API-06 grants (P-0871; TRX-646; MOD-15 rule 17; [WEB §5.5] item 4) on PostgreSQL. The
// grants store runs as the admin login: a grant of a live, gated document with a ready file is
// written with the address only hashed, W09 queued to it with the link's token sealed (both open
// as delivery opens them), audited with its reason; a document not grantable, an unknown enquiry,
// no field key and production (W09's placeholder copy) are refused; a revocation is audited and
// the link then answers expired. The open store runs as the member login through 0291's definer:
// the token opens the file as a short-lived attachment, each open counted.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'investor grants on PostgreSQL (P-0871)',
  () => {
    let member: Database;
    let admin: Database;
    let owner: postgres.Sql;
    let adminId = '';
    const documents: string[] = [];
    const media: string[] = [];
    const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const signed: { ref: unknown; options: unknown }[] = [];
    const storage = {
      presignDownload: (ref: unknown, options: unknown) => {
        signed.push({ ref, options });
        return {
          url: 'https://r2.example.test/signed',
          expiresAt: new Date('2027-01-01T00:00:00Z'),
        };
      },
    };

    beforeAll(async () => {
      member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
      owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p0871.${randomUUID()}@example.com`}, 'Test IR', 'IR', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
      adminId = a!.id;
    });
    afterAll(async () => {
      await owner`DELETE FROM notifications WHERE recipient_ref_id IN (
                  SELECT id FROM investor_document_grants WHERE document_id = ANY(${documents}::uuid[]))`;
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM investor_document_grants WHERE document_id = ANY(${documents}::uuid[])`;
        await tx`DELETE FROM investor_documents WHERE id = ANY(${documents}::uuid[])`;
        await tx`DELETE FROM media_library WHERE id = ANY(${media}::uuid[])`;
      });
      await owner`DELETE FROM admin_audit_log WHERE admin_id = ${adminId}::uuid`.catch(() => {});
      await owner`DELETE FROM admin_users WHERE id = ${adminId}::uuid`.catch(() => {});
      await Promise.all([member.close(), admin.close(), owner.end()]);
    });

    const document = async (opts: { visibility?: string; file?: string } = {}) =>
      owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        const [file] = await tx<{ id: string }[]>`
        INSERT INTO media_library (storage_key, kind, mime_type, bytes, licence, licence_ref, status)
        VALUES (${`cms/${randomUUID()}/deck.pdf`}, 'document', 'application/pdf', 1024, 'owned', 'test',
                ${opts.file ?? 'ready'})
        RETURNING id::text AS id`;
        media.push(file!.id);
        const [doc] = await tx<{ id: string }[]>`
        INSERT INTO investor_documents (title, kind, visibility, file_id, status, published_at, slug)
        VALUES ('Synthetic deck', 'deck', ${opts.visibility ?? 'gated'}, ${file!.id}::uuid,
                'published', now(), ${`deck-${randomUUID().slice(0, 8)}`})
        RETURNING id::text AS id`;
        documents.push(doc!.id);
        return doc!.id;
      });
    const context = (reason: string): AuditContext => ({
      actorKind: 'admin',
      adminId,
      permissionKey: 'investors.grant_access',
      reason,
    });
    const grants = (appEnv: 'local' | 'production' = 'local', withKey = true) =>
      postgresGrantsStore({ database: admin, cipher: withKey ? cipher : null, appEnv });
    const refusal = async (promise: Promise<unknown>) => {
      try {
        await promise;
        return 'accepted';
      } catch (error) {
        if (!(error instanceof ProblemError)) throw error;
        return error.code;
      }
    };
    /** The grant's W09 row, opened as delivery opens it. */
    const mail = async (grantId: string) => {
      const [row] = await owner<
        {
          code: string;
          kind: string;
          to: Uint8Array;
          hash: Uint8Array;
          params: Record<string, string>;
        }[]
      >`SELECT template_code AS code, recipient_kind AS kind, recipient_enc AS to,
             recipient_hash AS hash, params
        FROM notifications WHERE recipient_ref_id = ${grantId}::uuid`;
      return {
        code: row!.code,
        kind: row!.kind,
        to: text(await cipher.decrypt(RECIPIENT_COLUMN, grantId, row!.to)),
        hash: Buffer.from(row!.hash),
        token: text(
          await cipher.decrypt(
            TOKEN_COLUMN,
            grantId,
            Buffer.from(row!.params.token_enc!, 'base64'),
          ),
        ),
        params: Object.keys(row!.params),
      };
    };

    test('a grant: the address only hashed, W09 queued with the link token sealed, audited; the link opens the file, each open counted', async () => {
      const doc = await document();
      const made = await grants().create(context('Approved after the call'), doc, {
        recipientEmail: ' Fund@Example.TEST ',
      });
      expect(made).toMatchObject({
        document_id: doc,
        approved_by: adminId,
        open_count: 0,
        opened_at: null,
        revoked_at: null,
        contact_submission_id: null,
      });
      // The lifetime is investors.grant_link_days (7).
      const days = (Date.parse(made.link_expires_at) - Date.parse(made.created_at)) / 86_400_000;
      expect(Math.round(days)).toBe(7);
      const [stored] = await owner<{ hash: Uint8Array; token: Uint8Array }[]>`
      SELECT recipient_email_hash AS hash, token_hash AS token FROM investor_document_grants
       WHERE id = ${made.id}::uuid`;
      expect(Buffer.from(stored!.hash).equals(Buffer.from(addressHash('fund@example.test')))).toBe(
        true,
      );
      const sent = await mail(made.id);
      expect({ ...sent, hash: undefined, token: undefined }).toEqual({
        code: 'W09',
        kind: 'investor_contact',
        to: 'fund@example.test',
        hash: undefined,
        token: undefined,
        params: ['token_enc'],
      });
      expect(sent.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const [audit] = await owner<{ action: string; reason: string; target: string }[]>`
      SELECT action, reason, target_id AS target FROM admin_audit_log
       WHERE admin_id = ${adminId}::uuid AND target_id = ${made.id} ORDER BY created_at`;
      expect({ ...audit }).toEqual({
        action: 'cms.investor_document.grant',
        reason: 'Approved after the call',
        target: made.id,
      });

      const open = postgresOpenStore(member, storage);
      signed.length = 0;
      expect(await open.open(sent.token)).toEqual({
        url: 'https://r2.example.test/signed',
        expiresAt: new Date('2027-01-01T00:00:00Z'),
      });
      await open.open(sent.token);
      expect(signed[0]).toEqual({
        ref: { bucket: 'quarantine', key: expect.stringMatching(/^cms\/[0-9a-f-]+\/deck\.pdf$/) },
        options: {
          expiresInSeconds: DOCUMENT_URL_SECONDS,
          responseContentType: 'application/pdf',
          responseContentDisposition: expect.stringMatching(
            /^attachment; filename="deck-.+\.pdf"$/,
          ),
        },
      });
      const [listed] = (await grants().list(doc))!;
      expect(listed).toMatchObject({ id: made.id, open_count: 2 });
      expect(listed!.opened_at).not.toBeNull();
    });

    test('a revocation: audited with its reason; the link then answers expired; a second is illegal_state', async () => {
      const doc = await document();
      const made = await grants().create(context('For the data room'), doc, {
        recipientEmail: 'fund@example.test',
      });
      const { token } = await mail(made.id);
      const revoked = await grants().revoke(
        context('The fund withdrew'),
        doc,
        made.id,
        'The fund withdrew',
      );
      expect(revoked).toMatchObject({ id: made.id, revoked_by: adminId });
      expect(revoked.revoked_at).not.toBeNull();
      expect(await refusal(postgresOpenStore(member, storage).open(token))).toBe('expired');
      expect(
        await refusal(grants().revoke(context('again'), doc, made.id, 'again and again')),
      ).toBe('illegal_state');
      const actions = await owner<{ action: string }[]>`
      SELECT action FROM admin_audit_log WHERE target_id = ${made.id} ORDER BY created_at`;
      expect(actions.map((a) => a.action)).toEqual([
        'cms.investor_document.grant',
        'cms.investor_document.grant_revoke',
      ]);
    });

    test('refusals, nothing written: a public document, a file not ready, an unknown enquiry, an unknown document, no field key, production', async () => {
      const at = context('Checking the refusals');
      const input = { recipientEmail: 'fund@example.test' };
      expect(
        await refusal(grants().create(at, await document({ visibility: 'public' }), input)),
      ).toBe('illegal_state');
      expect(await refusal(grants().create(at, await document({ file: 'uploading' }), input))).toBe(
        'illegal_state',
      );
      const doc = await document();
      expect(
        await refusal(grants().create(at, doc, { ...input, contactSubmissionId: randomUUID() })),
      ).toBe('validation');
      expect(await refusal(grants().create(at, randomUUID(), input))).toBe('not_found');
      expect(await refusal(grants('local', false).create(at, doc, input))).toBe(
        'dependency_unavailable',
      );
      expect(await refusal(grants('production').create(at, doc, input))).toBe(
        'dependency_unavailable',
      );
      expect(await grants().list(doc)).toEqual([]);
      expect(await grants().list(randomUUID())).toBeNull();
    });

    // P-1054 (TRX-830, M10 stage 1): a file withdrawn from the library is neither granted nor opened.
    test('an archived or expired file is not granted or opened', async () => {
      const at = context('Checking archived and expired files');
      const input = { recipientEmail: 'fund@example.test' };
      const fileOf = async (doc: string) => {
        const [row] = await owner<{ id: string }[]>`
          SELECT file_id::text AS id FROM investor_documents WHERE id = ${doc}::uuid`;
        return row!.id;
      };
      const setFile = (doc: string, change: 'archived' | 'expired' | 'current') =>
        fileOf(doc).then(
          (id) => owner`
            UPDATE media_library
               SET archived_at = ${change === 'archived' ? new Date().toISOString() : null}::timestamptz,
                   expires_at = ${change === 'expired' ? new Date(Date.now() - 60_000).toISOString() : null}::timestamptz
             WHERE id = ${id}::uuid`,
        );
      for (const change of ['archived', 'expired'] as const) {
        // Granted while the file was current; the link answers expired once it is not.
        const doc = await document();
        const made = await grants().create(at, doc, input);
        const { token } = await mail(made.id);
        await setFile(doc, change);
        expect({
          change,
          open: await refusal(postgresOpenStore(member, storage).open(token)),
        }).toEqual({
          change,
          open: 'expired',
        });
        // No new grant either.
        expect({ change, grant: await refusal(grants().create(at, doc, input)) }).toEqual({
          change,
          grant: 'illegal_state',
        });
        // Current again: the link opens.
        await setFile(doc, 'current');
        expect(await refusal(postgresOpenStore(member, storage).open(token))).toBe('accepted');
      }
    });

    test('an unknown token is not_found; no storage is 503', async () => {
      expect(
        await refusal(
          postgresOpenStore(member, storage).open(randomBytes(32).toString('base64url')),
        ),
      ).toBe('not_found');
      expect(await refusal(postgresOpenStore(member, null).open('x'.repeat(43)))).toBe(
        'dependency_unavailable',
      );
    });
  },
);
