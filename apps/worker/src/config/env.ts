import { EnvironmentSchema } from '@1minitman/contracts';
import { isLoopbackEndpoint } from '@1minitman/storage';
import { z } from 'zod';
import { KEY_MODES } from '../backups/data-keys';

/** An optional setting: blank means unset. */
const optional = z
  .string()
  .optional()
  .transform((value) => (value?.trim() ? value.trim() : undefined));

const EnvSchema = z
  .object({
    APP_ENV: EnvironmentSchema.default('local'),
    APP_VERSION: z.string().default('0.1.0'),
    /** Business data, as the app_worker role (no schema changes). */
    WORKER_DATABASE_URL: z.url(),
    /**
     * P-1271 (TRX-1045): connections in the worker's (`WORKER_DATABASE_URL`) pool, per process. Optional: 4 (the value
     * before it was a setting). A whole number from 1 to 100; sized per instance against the
     * database's connection limit (P-1269).
     */
    WORKER_DATABASE_POOL_MAX: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? Number(value.trim()) : 4))
      .pipe(z.number().int().min(1).max(100)),
    /** pg-boss queue, as the app_queue role: owns the pgboss schema and nothing else. Direct connection. */
    QUEUE_DATABASE_URL: z.url(),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /** Sentry project of the worker. Empty turns error reporting off (local development). */
    SENTRY_DSN_WORKER: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? value.trim() : undefined))
      .pipe(z.url().optional()),
    // ---- backups.dump (MOD-00-WRK-02). All optional here: the job names what is missing when it
    // runs, and outside `local` a missing setting fails the job (src/backups/settings.ts).
    /** The read-only dump login (`app_backup`, BYPASSRLS), never the migration login. */
    BACKUP_DATABASE_URL: optional,
    /** `pg_dump` of the server's major version; found on PATH unless set. */
    PG_DUMP_PATH: optional,
    R2_ACCOUNT_ID: optional,
    R2_ENDPOINT: optional,
    R2_BUCKET_BACKUPS: optional,
    /** Credentials for the `backups` bucket only, apart from the media ones (1MM-DB-05 13.1). */
    R2_BACKUPS_ACCESS_KEY_ID: optional,
    R2_BACKUPS_SECRET_ACCESS_KEY: optional,
    /**
     * P-1064 (TRX-840): signs each erasure-log entry (HMAC-SHA256); once set, the replay refuses
     * entries without a valid signature. At least 32 characters; a secret, set per environment.
     */
    ERASURE_LOG_HMAC_KEY: optional.refine((v) => v === undefined || v.length >= 32, {
      message: 'ERASURE_LOG_HMAC_KEY needs at least 32 characters when set',
    }),
    /** During a rotation, the replaced key: still accepted by the replay, never used to sign. */
    ERASURE_LOG_HMAC_KEY_PREVIOUS: optional.refine((v) => v === undefined || v.length >= 32, {
      message: 'ERASURE_LOG_HMAC_KEY_PREVIOUS needs at least 32 characters when set',
    }),
    // ---- exports.admin.build and exports.admin.purge (MOD-01-WRK-02, TRX-118): the console
    // exports bucket, with the media token the API signs download links with. Optional: without
    // them a queued export ends `failed` (`storage_not_configured`).
    R2_ACCESS_KEY_ID: optional,
    R2_SECRET_ACCESS_KEY: optional,
    /** P-1055 (TRX-831): the evidence token (the clean copy of evidence); both or neither. */
    R2_EVIDENCE_ACCESS_KEY_ID: optional,
    R2_EVIDENCE_SECRET_ACCESS_KEY: optional,
    // P-1258 (TRX-1032; GAP-MOD04-57): the evidence bucket for evidence's clean copies; empty keeps
    // them in originals. Set it before any evidence is written, or run `evidence:copy` first.
    R2_BUCKET_EVIDENCE: optional,
    R2_BUCKET_EXPORTS: optional,
    // MOD-04-WRK-01: uploads are read from quarantine; processed renditions go to variants.
    // intro.audio.purge (MOD-08-WRK-02, TRX-269) reads quarantine and originals too, with no default:
    // a wrong bucket name would delete nothing and report success, so without them that job fails
    // (is skipped in `local`) and the rest of the worker runs on (GAP-MOD08-46).
    R2_BUCKET_QUARANTINE: optional,
    R2_BUCKET_ORIGINALS: optional,
    R2_BUCKET_VARIANTS: optional,
    /**
     * The translation snapshots bucket (`<env>-i18n-snapshots`, P-0346): set, `i18n.publish` checks
     * the snapshots there with the media token above (P-0348); unset, it reads I18N_SNAPSHOT_DIR.
     */
    R2_BUCKET_I18N_SNAPSHOTS: optional,
    /**
     * The invoice documents bucket (`<env>-invoice-documents`, P-0515): `invoices.render` writes
     * each receipt PDF there with the media token above (P-0526). Unset, nothing is rendered.
     */
    R2_BUCKET_INVOICES: optional,
    AWS_REGION: optional,
    AWS_ACCESS_KEY_ID: optional,
    AWS_SECRET_ACCESS_KEY: optional,
    /** The KMS key that wraps each dump's data key in `kms` mode (TRX-011). */
    AWS_KMS_KEY_ID: optional,
    /**
     * P-1360 (TRX-1135): the Rekognition face collection, the API's setting (P-1345). Set with the
     * AWS key above, the face template, its deletion and the media face match use AWS; empty, the
     * placeholders stand. Production refuses it without the region and a complete key.
     */
    AWS_REKOGNITION_COLLECTION_ID: optional,
    /**
     * How each dump's data key is wrapped (TRX-011 as amended 29 Nov 2026, 1MM-ADR-0082): `keypair`
     * by default outside production, `kms` in production, which accepts nothing else.
     */
    BACKUP_ENCRYPTION: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? value.trim() : undefined))
      .pipe(z.enum(KEY_MODES).optional()),
    /** `keypair` mode: the X25519 public key each dump's data key is sealed to. */
    BACKUP_PUBLIC_KEY: optional,
    /**
     * Read only to refuse it: the private key belongs to the restore runbook, never to a worker
     * host. Tolerated in `local` only, where every key is a throwaway.
     */
    BACKUP_PRIVATE_KEY: optional,
    // ---- notifications.deliver (MOD-11-followup-field-cipher, GAP-MOD11-13): the worker sends the
    // e-mail the outbox holds and opens what the API sealed in it. Optional outside production.
    /** Resend (OD-06): the API key with sending access. Required in production. */
    RESEND_API_KEY: optional,
    /** `Name <address@domain>` on a domain verified at Resend. Required in production. */
    EMAIL_FROM: optional,
    /**
     * The local master key that wraps field data keys before production (1MM-ADR-0083), the same
     * value as the API's in that environment: 32 random bytes in base64. Refused in production,
     * where the KMS key (`AWS_KMS_KEY_ID`) wraps them.
     */
    FIELD_ENCRYPTION_KEY: optional.refine(
      (v) => v === undefined || Buffer.from(v, 'base64').byteLength === 32,
      { message: 'must be 32 bytes in base64 (openssl rand -base64 32)' },
    ),
    // Link bases of the e-mails (MOD-11-WRK-01a, GAP-MOD11-14): the names the API, the bootstrap
    // CLI and the deploy workflow already use. A row whose link needs a missing one stays queued.
    /** The console's origin (`https://<admin host>`), the base of staff links. */
    ADMIN_CONSOLE_ORIGIN: optional.refine((v) => v === undefined || /^https?:\/\/[^/]+$/.test(v), {
      message: 'must be an origin such as https://admin.example.com, with no path',
    }),
    /** The public site's URL, the base of every other web link. */
    PUBLIC_SITE_URL: optional.pipe(z.url().optional()),
    /**
     * The API's public URL: the base of the `List-Unsubscribe` link of member marketing and optional
     * e-mail (P-0612, GAP-MOD11-07). Unset, that mail goes without the header and the run warns.
     */
    PUBLIC_API_URL: optional.pipe(z.url().optional()),
    // The website deployer (MOD-15-OPS-01, P-1128, TRX-902; apps/worker/src/site). All optional:
    // until every one is set (with PUBLIC_SITE_URL above and vendor_settings.cloudflare.zone_id),
    // `site.publish` uses the placeholder, which keeps runs queued outside local, dev and test.
    /** Fine-grained GitHub token: Actions read and write on this repository only. */
    SITE_BUILD_GITHUB_TOKEN: optional,
    /** `owner/name` of the repository holding the site-only workflow. */
    SITE_BUILD_GITHUB_REPOSITORY: optional.refine(
      (v) => v === undefined || /^[\w.-]+\/[\w.-]+$/.test(v),
      { message: 'must be owner/name' },
    ),
    /** The workflow file (`site-publish.yml`). */
    SITE_BUILD_WORKFLOW: optional,
    /** The branch the workflow is dispatched on. */
    SITE_BUILD_REF: optional,
    /** Cloudflare token: Pages read and edit, Zone cache purge; not CLOUDFLARE_API_TOKEN. */
    CLOUDFLARE_SITE_TOKEN: optional,
    CLOUDFLARE_ACCOUNT_ID: optional,
    /** The site's Pages project (`1minitman-<environment>-site`). */
    CLOUDFLARE_PAGES_PROJECT_SITE: optional,
    /** Cloudflare Access service token: the smoke test outside production. */
    CF_ACCESS_CLIENT_ID: optional,
    CF_ACCESS_CLIENT_SECRET: optional,
    // SMS and the inbox signal (MOD-11-WRK-01b, TRX-151). Termii stays optional everywhere, as on
    // the API: without it SMS rows stay queued. TERMII_SECRET_KEY is the API's (webhooks).
    /** Termii (OD-06): the API key. */
    TERMII_API_KEY: optional,
    /** The sender name approved at Termii. */
    TERMII_SENDER_ID: optional,
    /** The account's own base URL, from the Termii dashboard. */
    TERMII_BASE_URL: optional.pipe(z.url().optional()),
    /**
     * The API's Redis, where the worker clears `badge:{user_id}` and publishes `inbox.changed`
     * (GAP-MOD11-16). Required in production; elsewhere, without it, the badge rebuilds on read.
     */
    REDIS_URL: optional.pipe(z.url().optional()),
    // External alerts (P-1087, TRX-863, TRX-097): the console notifications of priority 1, and
    // `job.failed` and the safety alerts, go to the on-call alias and the team chat, never with
    // their title or body. Each unset channel is off; outside local the worker warns at startup.
    /** The on-call e-mail alias. Sent through Resend (RESEND_API_KEY). */
    ALERTS_EMAIL_TO: optional.pipe(z.email().optional()),
    /** `Name <address@domain>` of the alerts; EMAIL_FROM when unset. */
    ALERTS_EMAIL_FROM: optional,
    /** A team chat's incoming webhook: a JSON `{ "text": … }` POST. A secret: never logged. */
    ALERTS_CHAT_WEBHOOK_URL: optional.pipe(z.url().optional()),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && env.BACKUP_ENCRYPTION === 'keypair') {
      ctx.addIssue({
        code: 'custom',
        path: ['BACKUP_ENCRYPTION'],
        message: 'production backups use a KMS data key (TRX-011): set kms or leave it empty',
      });
    }
    if (env.APP_ENV === 'production') {
      for (const name of [
        'RESEND_API_KEY',
        'EMAIL_FROM',
        'ADMIN_CONSOLE_ORIGIN',
        'PUBLIC_SITE_URL',
      ] as const) {
        if (!env[name]) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: 'required in production: the worker sends the outbox e-mail',
          });
        }
      }
      if (!env.REDIS_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['REDIS_URL'],
          message: 'required in production: the worker refreshes inbox badges',
        });
      }
      if (
        env.AWS_REKOGNITION_COLLECTION_ID &&
        (!env.AWS_REGION || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['AWS_REKOGNITION_COLLECTION_ID'],
          message: 'needs AWS_REGION, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in production',
        });
      }
      if (env.FIELD_ENCRYPTION_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['FIELD_ENCRYPTION_KEY'],
          message: 'refused in production: field data keys are wrapped by KMS (AWS_KMS_KEY_ID)',
        });
      }
    }
    if (
      env.APP_ENV !== 'local' &&
      (env.ADMIN_CONSOLE_ORIGIN?.startsWith('http:') ||
        env.PUBLIC_SITE_URL?.startsWith('http:') ||
        env.PUBLIC_API_URL?.startsWith('http:'))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [
          env.ADMIN_CONSOLE_ORIGIN?.startsWith('http:')
            ? 'ADMIN_CONSOLE_ORIGIN'
            : env.PUBLIC_SITE_URL?.startsWith('http:')
              ? 'PUBLIC_SITE_URL'
              : 'PUBLIC_API_URL',
        ],
        message: 'must use https outside local',
      });
    }
    if (env.APP_ENV !== 'local' && env.ALERTS_CHAT_WEBHOOK_URL?.startsWith('http:')) {
      ctx.addIssue({
        code: 'custom',
        path: ['ALERTS_CHAT_WEBHOOK_URL'],
        message: 'must use https outside local',
      });
    }
    // P-1294 (TRX-1068): `pnpm dev:media` points R2_ENDPOINT at a store on this machine over
    // http. A hosted worker refuses both, so a copied local setting never sends media off R2.
    if (
      env.APP_ENV !== 'local' &&
      env.R2_ENDPOINT &&
      (env.R2_ENDPOINT.startsWith('http:') || isLoopbackEndpoint(env.R2_ENDPOINT))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['R2_ENDPOINT'],
        message: 'must be an https endpoint off this machine outside local',
      });
    }
    if (env.APP_ENV !== 'local' && env.BACKUP_PRIVATE_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['BACKUP_PRIVATE_KEY'],
        message: 'never set on a worker host; only the restore runbook uses it',
      });
    }
  });

export type WorkerEnv = z.infer<typeof EnvSchema>;

export const loadEnv = (source: Record<string, string | undefined> = process.env) => {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(
      `Invalid environment. Check .env.development against .env.example:\n${lines.join('\n')}`,
    );
  }
  return parsed.data;
};
