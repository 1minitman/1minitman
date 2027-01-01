import { maskEmail } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import {
  SenderError,
  type EmailSender,
  type PushSender,
  type SmsSender,
} from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import {
  copyKeysOf,
  FALLBACK_LOCALE,
  previewItems,
  testMessage,
  type CopyRow,
  type IcuCheck,
  type PreviewItem,
  type PreviewTemplate,
} from '../domain/preview';
import type { Refusal, Result } from './template-repository';
import { maskNumber, maskToken, type TestDestinationStore } from './test-destinations';

// Preview and the e-mail test send of a template (MOD-11-API-04b; [ADM A25]; TRX-164). The copy is
// read as delivery reads it: published strings, the asked locale then `en` (rule 14). A test send
// goes to the calling admin's own address only, read here from `admin_users` by the session's
// admin id; nothing in the request can name another recipient.

type Params = Readonly<Record<string, string | number | boolean>>;
/** A transaction, or the pool for a plain read. */
type Reader = Tx | Database['db'];
export type RecipientKind = 'member' | 'admin';

/** The link bases (GAP-MOD11-20): `PUBLIC_SITE_URL` for members, the console for staff. */
export interface LinkBases {
  site: string | undefined;
  console: string | undefined;
}

export interface PreviewRequest {
  params: Params;
  locales?: readonly string[] | undefined;
  channels?: readonly string[] | undefined;
  recipientKind: RecipientKind;
}

export interface TestSendRequest {
  locale: string;
  params: Params;
  recipientKind: RecipientKind;
  /** P-1423 (TRX-1198): e-mail unless said. */
  channel?: 'email' | 'push' | 'sms';
}

export interface TemplatePreview {
  preview(
    code: string,
    request: PreviewRequest,
  ): Promise<Result<{ code: string; items: PreviewItem[] }>>;
  testSend(
    context: AuditContext,
    /** The signed-in admin, whose own address is the only recipient. */
    adminId: string,
    code: string,
    request: TestSendRequest,
  ): Promise<Result<{ sent_to: string; subject: string }>>;
}

/** The app locales, in the order A25 shows them. */
export const PREVIEW_LOCALES = ['en', 'pcm', 'fr'] as const;

const template = async (tx: Reader, code: string) => {
  const [row] = (await tx.execute(sql`
    SELECT code, channels::text[] AS channels, title_key, body_key, deep_link
      FROM notification_templates WHERE code = ${code}`)) as unknown as PreviewTemplate[];
  return row;
};

const copyOf = async (tx: Reader, keys: readonly string[], locales: readonly string[]) =>
  (
    (await tx.execute(sql`
      SELECT key, locale::text AS locale, value, is_icu FROM i18n_strings
       WHERE key IN (${sql.join(
         keys.map((key) => sql`${key}`),
         sql`, `,
       )}) AND status = 'published'
         AND locale::text IN (${sql.join(
           [...new Set([...locales, FALLBACK_LOCALE])].map((locale) => sql`${locale}`),
           sql`, `,
         )})`)) as unknown as { key: string; locale: string; value: string; is_icu: boolean }[]
  ).map((row): CopyRow => ({
    key: row.key,
    locale: row.locale,
    value: row.value,
    isIcu: row.is_icu,
  }));

const fieldRefusal = (path: string, message: string): Refusal => ({
  ok: false,
  code: 'validation',
  details: { errors: [{ path, code: 'invalid_format', message }] },
});

/** Ends the test send's transaction with a refusal: nothing is sent or audited. */
class Stop extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}

export const createTemplatePreview = (deps: {
  database: Database;
  email: EmailSender;
  /** P-1423: the push and SMS senders and the admin's own destinations; absent, those refuse 503. */
  push?: PushSender | null;
  sms?: SmsSender | null;
  destinations?: TestDestinationStore;
  links: LinkBases;
  icuCheck: IcuCheck;
}): TemplatePreview => {
  const base = (kind: RecipientKind) =>
    (kind === 'admin' ? deps.links.console : deps.links.site) || undefined;

  return {
    async preview(code, request) {
      {
        const tx = deps.database.db;
        const found = await template(tx, code);
        if (!found) return { ok: false, code: 'not_found' } as const;
        const channels = request.channels ?? found.channels;
        const absent = channels.filter((channel) => !found.channels.includes(channel));
        if (absent.length > 0) {
          return fieldRefusal('channels', `The template is not sent on: ${absent.join(', ')}`);
        }
        const locales = request.locales ?? PREVIEW_LOCALES;
        const strings = await copyOf(tx, copyKeysOf(found), locales);
        const items = previewItems(
          found,
          strings,
          { params: request.params, locales, channels, linkBase: base(request.recipientKind) },
          deps.icuCheck,
        );
        return { ok: true, value: { code, items } } as const;
      }
    },

    async testSend(context, adminId, code, request) {
      const channel = request.channel ?? 'email';
      try {
        // P-1423 (TRX-1198): push and SMS go to the admin's own destination, opened before the
        // transaction (no key service call inside it). The session's admin, never the request.
        let destination: string | null = null;
        if (channel !== 'email') {
          const sender = channel === 'push' ? deps.push : deps.sms;
          if (!sender || !deps.destinations) return { ok: false, code: 'dependency_unavailable' };
          destination = await deps.destinations.open(adminId, channel);
          if (destination === null) {
            return fieldRefusal(
              'channel',
              `You have no ${channel === 'push' ? 'push' : 'SMS'} test destination: set one under /me/test-destinations`,
            );
          }
        }
        const ready = await withAuditedAdminTx(deps.database, context, async (tx, audit) => {
          const found = await template(tx, code);
          if (!found) throw new Stop({ ok: false, code: 'not_found' });
          if (!found.channels.includes(channel)) {
            throw new Stop(fieldRefusal('channel', `The template is not sent by ${channel}`));
          }
          const strings = await copyOf(tx, copyKeysOf(found), [request.locale]);
          const message = testMessage(
            found,
            strings,
            {
              locale: request.locale,
              channel,
              params: request.params,
              linkBase: base(request.recipientKind),
            },
            deps.icuCheck,
          );
          if (!message.ok) throw new Stop(fieldRefusal(message.path, message.message));
          let to = destination ?? '';
          let sentTo: string;
          if (channel === 'email') {
            // The recipient is the session's admin, never a value of the request.
            const [admin] = (await tx.execute(sql`
              SELECT email FROM admin_users WHERE id = ${adminId}::uuid`)) as unknown as {
              email: string;
            }[];
            if (!admin) throw new Stop({ ok: false, code: 'not_found' });
            to = admin.email;
            sentTo = maskEmail(admin.email);
          } else {
            sentTo = channel === 'sms' ? maskNumber(to) : maskToken(to);
          }
          await audit({
            action: 'template.test_send',
            targetType: 'notification_templates',
            targetId: code,
            before: null,
            // The template is the row's target: a field named with `code` is a secret word.
            after: { locale: request.locale, channel, sent_to: sentTo },
            plain: ['locale', 'channel', 'sent_to'],
          });
          return { to, sentTo, subject: message.subject, text: message.text };
        });
        // P-1394 (TRX-1169, amending TRX-164 (5); coordinator, 1 Jan 2027): the audit commits
        // first, so a refused audit still sends nothing; the vendor call then runs with no
        // transaction open. A failed send is recorded by a second row, not erased with the first.
        try {
          if (channel === 'email') {
            await deps.email.send({ to: ready.to, subject: ready.subject, text: ready.text });
          } else if (channel === 'sms') {
            await deps.sms!.send({ to: ready.to, body: ready.text });
          } else {
            const [ticket] = await deps.push!.send([
              { to: ready.to, title: ready.subject, body: ready.text },
            ]);
            // A ticket Expo refused is a refused send, as a whole-call failure is.
            if (ticket?.status !== 'ok') throw new SenderError(deps.push!.provider, 'rejected');
          }
        } catch (error) {
          // The vendor's failure carries no address or body (1MM-STD-16 section 6).
          if (!(error instanceof SenderError)) throw error;
          await withAuditedAdminTx(deps.database, context, (_tx, audit) =>
            audit({
              action: 'template.test_send_failed',
              targetType: 'notification_templates',
              targetId: code,
              before: null,
              after: { locale: request.locale, channel, sent_to: ready.sentTo },
              plain: ['locale', 'channel', 'sent_to'],
            }),
          );
          return { ok: false, code: 'provider_error' } as const;
        }
        const value = { sent_to: ready.sentTo, subject: ready.subject };
        return { ok: true, value };
      } catch (error) {
        if (error instanceof Stop) return error.refusal;
        throw error;
      }
    },
  };
};
