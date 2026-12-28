import { EnvironmentSchema } from '@1minitman/contracts';
import { z } from 'zod';
import { KEY_MODES } from '../backups/data-keys';

/** An optional setting: blank means unset. */
const optional = z
  .string()
  .optional()
  .transform((value) => (value?.trim() ? value.trim() : undefined));

/**
 * P-1162 (TRX-936; the P-1161 survey's rows (a)): settings a hosted worker cannot do without. Each
 * was optional, so a missing one left rows queued or failed a job each run while the worker still
 * started. Required in every environment but `local`: staging behaves as production. The reason
 * is the feature that is lost, printed with the name (never the value).
 */
const REQUIRED_OUTSIDE_LOCAL = {
  RESEND_API_KEY: 'the worker sends the outbox e-mail',
  EMAIL_FROM: 'the worker sends the outbox e-mail',
  ADMIN_CONSOLE_ORIGIN: 'the base of staff links in the outbox e-mail',
  PUBLIC_SITE_URL: 'the base of member links in the outbox e-mail',
  PUBLIC_API_URL: 'the List-Unsubscribe link of marketing and optional e-mail',
  REDIS_URL: 'the heartbeat, external alerts, inbox badges and live signals',
  R2_ACCESS_KEY_ID: 'the media token: media processing, exports, web uploads and purges',
  R2_SECRET_ACCESS_KEY: 'the media token: media processing, exports, web uploads and purges',
  R2_BUCKET_QUARANTINE: 'media processing, web uploads and purges',
  R2_BUCKET_ORIGINALS: 'media processing and purges',
  R2_BUCKET_VARIANTS: 'media processing',
  R2_BUCKET_EXPORTS: 'the console exports',
  R2_BUCKET_INVOICES: 'receipt PDFs (invoices.render)',
  BACKUP_DATABASE_URL: 'the nightly dump',
  R2_BUCKET_BACKUPS: 'the nightly dump and the erasure log',
  R2_BACKUPS_ACCESS_KEY_ID: 'the backups token: the nightly dump and the erasure log',
  R2_BACKUPS_SECRET_ACCESS_KEY: 'the backups token: the nightly dump and the erasure log',
  TRIAL_IDENTITY_KEY: 'the keyed trial identity (the unkeyed fallback is local only, GAP-MOD10-96)',
} as const;

/**
 * The KMS settings that stand in for FIELD_ENCRYPTION_KEY before production (1MM-ADR-0083). The
 * production KMS requirement stays with #559 (P-0569).
 */
const KMS_SETTINGS = [
  'AWS_REGION',
  'AWS_KMS_KEY_ID',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
] as const;

const EnvSchema = z
  .object({
    /**
     * P-1132 (TRX-906): required, as the API's is. A worker without it used to run every local
     * fallback (console e-mail and SMS, local buckets, keypair backups) wherever it was deployed.
     */
    APP_ENV: EnvironmentSchema,
    APP_VERSION: z.string().default('0.1.0'),
    /** Business data, as the app_worker role (no schema changes). */
    WORKER_DATABASE_URL: z.url(),
    /** pg-boss queue, as the app_queue role: owns the pgboss schema and nothing else. Direct connection. */
    QUEUE_DATABASE_URL: z.url(),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /** Sentry project of the worker. Empty turns error reporting off (local development). */
    SENTRY_DSN_WORKER: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? value.trim() : undefined))
      .pipe(z.url().optional()),
    // ---- backups.dump (MOD-00-WRK-02). Optional on `local`, where the job names what is missing
    // when it runs; required elsewhere (P-1162, `REQUIRED_OUTSIDE_LOCAL` below).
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
    }), // P-1132: required in production (below).
    /** During a rotation, the replaced key: still accepted by the replay, never used to sign. */
    ERASURE_LOG_HMAC_KEY_PREVIOUS: optional.refine((v) => v === undefined || v.length >= 32, {
      message: 'ERASURE_LOG_HMAC_KEY_PREVIOUS needs at least 32 characters when set',
    }),
    // ---- exports.admin.build and exports.admin.purge (MOD-01-WRK-02, TRX-118): the console
    // exports bucket, with the media token the API signs download links with. Required outside
    // local (P-1162); on `local`, without them a queued export ends `failed` (`storage_not_configured`).
    R2_ACCESS_KEY_ID: optional,
    R2_SECRET_ACCESS_KEY: optional,
    /** P-1055 (TRX-831): the evidence token (the clean copy of evidence); both or neither. */
    R2_EVIDENCE_ACCESS_KEY_ID: optional,
    R2_EVIDENCE_SECRET_ACCESS_KEY: optional,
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
    // e-mail the outbox holds and opens what the API sealed in it. Required outside local (P-1162).
    /** Resend (OD-06): the API key with sending access. */
    RESEND_API_KEY: optional,
    /** `Name <address@domain>` on a domain verified at Resend. */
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
     * (GAP-MOD11-16), and of the heartbeat and external alerts. Required outside local (P-1162);
     * on `local`, without it, the badge rebuilds on read.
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
    // P-1132 (TRX-906): names the worker read outside this schema (P-1130 M3), now validated at
    // start-up with the rest. Their readers are unchanged.
    /** Twilio (GAP-MOD11-18), never used on `local`; production needs the Messaging Service. */
    TWILIO_ACCOUNT_SID: optional,
    TWILIO_AUTH_TOKEN: optional,
    TWILIO_MESSAGING_SERVICE_SID: optional,
    /** Twilio's default or trial sender, outside production only. */
    TWILIO_FROM_NUMBER: optional,
    /** Expo's push access token, when the project requires one. */
    EXPO_PUSH_ACCESS_TOKEN: optional,
    /** RevenueCat's secret API key (billing.sync, store subscriptions). */
    REVENUECAT_SECRET_API_KEY: optional,
    /** Flutterwave's secret key (billing.sync, web subscriptions). */
    FLUTTERWAVE_SECRET_KEY: optional,
    /**
     * The key that pseudonymises trial identities (billing.sync), at least 32 characters (P-1130
     * L1): the API's value. Required outside local (P-1162).
     */
    TRIAL_IDENTITY_KEY: optional.refine((v) => v === undefined || v.length >= 32, {
      message: 'TRIAL_IDENTITY_KEY needs at least 32 characters when set',
    }),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && env.BACKUP_ENCRYPTION === 'keypair') {
      ctx.addIssue({
        code: 'custom',
        path: ['BACKUP_ENCRYPTION'],
        message: 'production backups use a KMS data key (TRX-011): set kms or leave it empty',
      });
    }
    // P-1162 (TRX-936): the hosted settings, named one by one (never their values). The e-mail
    // settings and REDIS_URL were required in production only; staging now behaves the same.
    if (env.APP_ENV !== 'local') {
      for (const [name, reason] of Object.entries(REQUIRED_OUTSIDE_LOCAL) as [
        keyof typeof REQUIRED_OUTSIDE_LOCAL,
        string,
      ][]) {
        if (!env[name]) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: `required outside local: ${reason}`,
          });
        }
      }
      if (!env.R2_ACCOUNT_ID && !env.R2_ENDPOINT) {
        ctx.addIssue({
          code: 'custom',
          path: ['R2_ACCOUNT_ID'],
          message: 'required outside local (or R2_ENDPOINT): the account of the R2 tokens',
        });
      }
      // Before production the local master key opens the outbox (or KMS, when it is being proven
      // there), and dumps are sealed to the key pair unless BACKUP_ENCRYPTION is kms. Production
      // (KMS only, for field keys and dumps) is #559's (P-0569).
      const kmsMissing = KMS_SETTINGS.filter((name) => !env[name]);
      const kmsDumps = env.APP_ENV === 'production' || env.BACKUP_ENCRYPTION === 'kms';
      if (env.APP_ENV !== 'production' && !env.FIELD_ENCRYPTION_KEY && kmsMissing.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['FIELD_ENCRYPTION_KEY'],
          message:
            'required outside local (or the AWS KMS settings): the worker opens sealed outbox rows with it',
        });
      }
      if (!kmsDumps && !env.BACKUP_PUBLIC_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['BACKUP_PUBLIC_KEY'],
          message: 'required outside local in keypair mode: each dump is sealed to it',
        });
      }
    }
    if (env.APP_ENV === 'production') {
      // P-1132 (P-1130 M5): unsigned erasure entries would be written, and accepted by the replay.
      if (!env.ERASURE_LOG_HMAC_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['ERASURE_LOG_HMAC_KEY'],
          message: 'required in production: the worker signs every erasure-log entry (TRX-840)',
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
    if (env.APP_ENV !== 'local' && env.BACKUP_PRIVATE_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['BACKUP_PRIVATE_KEY'],
        message: 'never set on a worker host; only the restore runbook uses it',
      });
    }
    // P-1132 (P-1130 M3): Twilio as the API selects it (notifications senders.ts): outside local,
    // either credential selects it; then both are needed, and production sends only through a
    // Messaging Service. The worker used to drop to no sender without a word.
    if (env.APP_ENV !== 'local' && (env.TWILIO_ACCOUNT_SID || env.TWILIO_AUTH_TOKEN)) {
      for (const name of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'] as const) {
        if (!env[name]) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: 'Twilio is selected (one of its credentials is set): both are required',
          });
        }
      }
      if (env.APP_ENV === 'production' && !env.TWILIO_MESSAGING_SERVICE_SID) {
        ctx.addIssue({
          code: 'custom',
          path: ['TWILIO_MESSAGING_SERVICE_SID'],
          message: 'production sends SMS through Twilio only with a Messaging Service',
        });
      }
      if (
        env.APP_ENV !== 'production' &&
        !env.TWILIO_MESSAGING_SERVICE_SID &&
        !env.TWILIO_FROM_NUMBER
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['TWILIO_MESSAGING_SERVICE_SID'],
          message: 'Twilio needs a Messaging Service, or outside production a from-number',
        });
      }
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

/**
 * P-1132 (TRX-906): the environment a job reads when each run starts, in place of
 * `process.env.APP_ENV ?? 'local'`. A missing or unknown value is refused, never taken as local.
 */
export const appEnvFromProcess = (
  source: Record<string, string | undefined> = process.env,
): z.infer<typeof EnvironmentSchema> => {
  const parsed = EnvironmentSchema.safeParse(source.APP_ENV?.trim());
  if (!parsed.success) {
    throw new Error(
      `APP_ENV must be one of ${EnvironmentSchema.options.join(', ')}; got ${source.APP_ENV === undefined ? 'nothing' : 'another value'}`,
    );
  }
  return parsed.data;
};
