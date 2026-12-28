import { EnvironmentSchema } from '@1minitman/contracts';
import { z } from 'zod';
import { PWNED_RANGE_URL } from '../platform/passwords/breach';

const csv = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

/** `openssl rand -hex 32` gives 64; anything under 32 characters is too easy to guess. */
const ORIGIN_SECRET_MIN_LENGTH = 32;

/** **Recommendation** (GAP-MOD00-39): a low rate, as GAP-MOD00-12 asks, within the free plan. */
const DEFAULT_TRACES_SAMPLE_RATE = 0.1;

/** The `.env.example` bucket names, which stand in for missing ones on a local machine only. */
export const LOCAL_BUCKETS = {
  R2_BUCKET_QUARANTINE: 'media-quarantine',
  R2_BUCKET_ORIGINALS: 'media-originals',
  R2_BUCKET_VARIANTS: 'media-variants',
  R2_BUCKET_EXPORTS: 'exports',
  R2_BUCKET_BACKUPS: 'backups',
} as const;

/**
 * P-1162 (TRX-936; the P-1161 survey's rows (a)): settings a hosted API cannot do without. Each was
 * optional, so a missing one switched its feature off with one log line or none and the deploy
 * still went green. Required in every environment but `local`: staging behaves as production.
 * The reason is the feature that is lost, printed with the name (never the value).
 */
const REQUIRED_OUTSIDE_LOCAL = {
  ADMIN_EDGE_SECRET: 'the whole admin surface answers 404 without it',
  ADMIN_CONSOLE_ORIGIN: 'admin passkeys are off without it',
  PUBLIC_SITE_URL: 'the base of {link} in template previews and test sends',
  PUBLIC_API_URL: 'trusted-contact SMS replies are checked against it',
  R2_ACCESS_KEY_ID: 'the media token: member media, export links and evidence',
  R2_SECRET_ACCESS_KEY: 'the media token: member media, export links and evidence',
  R2_BUCKET_INVOICES: 'receipt links',
  R2_BUCKET_I18N_SNAPSHOTS: 'translation publishing (the snapshot directory is local only)',
  RESEND_API_KEY: "the API's own e-mail sends",
  EMAIL_FROM: "the API's own e-mail sends",
  RESEND_WEBHOOK_SECRET: 'bounces and complaints become suppressions through the webhook',
  CMS_BUILD_TOKEN: "the website build's content export",
  CMS_PREVIEW_SECRET: 'CMS preview links',
  REDIRECT_EVENTS_SECRET: '/get and QR redirect counts',
  PUBLIC_FORM_TOKEN_KEY: 'every website form',
  TRIAL_IDENTITY_KEY: 'the keyed trial identity (the unkeyed fallback is local only, GAP-MOD10-96)',
} as const;

/**
 * The KMS settings that stand in for FIELD_ENCRYPTION_KEY before production (1MM-ADR-0083);
 * AWS_REGION has a default. Production's KMS requirement stays with #559 (P-0569).
 */
const KMS_SETTINGS = ['AWS_KMS_KEY_ID', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;

/** Everything the API reads from the environment, validated once at start-up. */
const EnvSchema = z
  .object({
    /**
     * Required, with no default: a hosted deploy that forgot it would otherwise run as `local`,
     * where `originLock()` refuses nothing (MOD-00 rule 9).
     */
    APP_ENV: EnvironmentSchema,
    APP_VERSION: z.string().default('0.1.0'),
    API_PORT: z.coerce.number().int().default(4000),
    /** Member surface (/v1): the app_api login, subject to row-level security. */
    DATABASE_URL: z.url(),
    /** Admin surface (/admin/v1): the app_admin_api login, bypasses row-level security. */
    ADMIN_DATABASE_URL: z.url(),
    REDIS_URL: z.url(),
    /** Browser origins allowed to call the API (admin console, web app, website). */
    CORS_ALLOWED_ORIGINS: csv,
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /**
     * The value Cloudflare sends in the origin secret header (`originLock()`, MOD-00 rule 9).
     * Required outside `local`, where the API refuses to start without it.
     */
    ORIGIN_SHARED_SECRET: z.string().default(''),
    /**
     * Whether Cloudflare's `cf-ipcity` header is the edge's own (TRX-182): only once the owner has
     * turned on the zone's visitor location headers and checked that a client's own `cf-ipcity` is
     * written over (GAP-MOD03-90). `false` in every environment until then: no city is recorded
     * and N18 says "an unknown place". Exactly `true` or `false`.
     */
    TRUST_EDGE_CITY_HEADER: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    /**
     * The value the admin edge Worker sends in `X-Admin-Edge` (TRX-009, MOD-01-API-01): only
     * requests forwarded from the console's own origin reach `/admin/v1`. Empty on `local` closes the
     * admin surface (404); required elsewhere (P-1162). `openssl rand -hex 32`.
     */
    ADMIN_EDGE_SECRET: z
      .string()
      .default('')
      .refine((v) => v === '' || v.length >= ORIGIN_SECRET_MIN_LENGTH, {
        message: 'ADMIN_EDGE_SECRET needs at least 32 characters when set',
      }),
    /**
     * The edge secret the website's Pages Function signs its `/get` and QR counts with (TRX-639,
     * MOD-15-API-10): HMAC-SHA256 over `timestamp + "." + raw body`. Empty: the route answers 503
     * and counts nothing. `openssl rand -hex 32`; the same value goes in the website's env.
     */
    REDIRECT_EVENTS_SECRET: z
      .string()
      .default('')
      .refine((v) => v === '' || v.length >= ORIGIN_SECRET_MIN_LENGTH, {
        message: 'REDIRECT_EVENTS_SECRET needs at least 32 characters when set',
      }),
    /**
     * The website build's read-only token for `GET /public/v1/content/export` (MOD-15-API-07,
     * P-0856, TRX-630), sent as `Authorization: Bearer`. Empty: the export answers 503.
     * `openssl rand -hex 32`; the same value goes in the website build's env (MOD-15-OPS-01).
     */
    CMS_BUILD_TOKEN: z
      .string()
      .default('')
      .refine((v) => v === '' || v.length >= ORIGIN_SECRET_MIN_LENGTH, {
        message: 'CMS_BUILD_TOKEN needs at least 32 characters when set',
      }),
    /**
     * The key CMS preview links are signed with (HMAC-SHA256; MOD-15-API-07, P-0856). Empty:
     * creating or opening a preview link answers 503. Changing it voids every open link.
     * `openssl rand -hex 32`; the API alone holds it.
     */
    CMS_PREVIEW_SECRET: z
      .string()
      .default('')
      .refine((v) => v === '' || v.length >= ORIGIN_SECRET_MIN_LENGTH, {
        message: 'CMS_PREVIEW_SECRET needs at least 32 characters when set',
      }),
    /**
     * Cloudflare R2, the storage port (MOD-00 plan section 4.1 behaviour 14). Optional until the
     * first caller wires the port in (MOD-04); `r2ConfigFromEnv()` names what is missing then.
     */
    R2_ACCOUNT_ID: z.string().default(''),
    R2_ENDPOINT: z.union([z.literal(''), z.url()]).default(''),
    R2_ACCESS_KEY_ID: z.string().default(''),
    R2_SECRET_ACCESS_KEY: z.string().default(''),
    /**
     * P-1055 (TRX-831): the evidence token. Report and appeal evidence, age-check documents and
     * privacy evidence are signed with it, apart from the media token; both or neither. Unset,
     * the media token signs them (the separation is then in the key prefix only).
     */
    R2_EVIDENCE_ACCESS_KEY_ID: z.string().default(''),
    R2_EVIDENCE_SECRET_ACCESS_KEY: z.string().default(''),
    /**
     * The bucket names (P-0532, TRX-317): required outside local, where a missing one stops the
     * API at start and is named; on a local machine the `.env.example` name stands in
     * (`LOCAL_BUCKETS`). Never a default name on a hosted environment.
     */
    R2_BUCKET_QUARANTINE: z.string().default(''),
    R2_BUCKET_ORIGINALS: z.string().default(''),
    R2_BUCKET_VARIANTS: z.string().default(''),
    R2_BUCKET_EXPORTS: z.string().default(''),
    R2_BUCKET_BACKUPS: z.string().default(''),
    /**
     * Translation publish snapshots (MOD-02-API-08, TRX-129): a directory until the owner creates
     * an R2 bucket for them. Relative paths are from the API's working directory.
     */
    I18N_SNAPSHOT_DIR: z.string().min(1).default('.data/i18n-snapshots'),
    /**
     * The R2 bucket for translation publish snapshots (`<env>-i18n-snapshots`, P-0341; P-0346).
     * Set, the API keeps snapshots there with the `R2_*` credentials above and `I18N_SNAPSHOT_DIR`
     * is unused; empty (local, tests), they stay in the directory.
     */
    R2_BUCKET_I18N_SNAPSHOTS: z.string().default(''),
    /**
     * The private bucket for receipt PDFs (`<env>-invoice-documents`, no expiry; GAP-MOD10-36,
     * P-0510). Set, the receipt route signs links there with the `R2_*` credentials above; empty,
     * it answers 503 for a rendered receipt.
     */
    R2_BUCKET_INVOICES: z.string().default(''),
    /**
     * Messaging vendors (MOD-11-API-01, slice A). Resend's key, sender and webhook secret are
     * required outside local (P-1162); Termii stays optional: without its settings the sender
     * prints on `local` and refuses every send elsewhere, and its webhook answers 503 (P-1038). `infra/README.md` ("Messaging vendors") has
     * the steps.
     */
    RESEND_API_KEY: z.string().default(''),
    /** `Name <address@domain>`, on the domain verified at Resend. */
    EMAIL_FROM: z.string().default(''),
    /** Signing secret of the Resend webhook endpoint (`whsec_…`). */
    RESEND_WEBHOOK_SECRET: z
      .string()
      .default('')
      .refine((value) => value === '' || /^whsec_[A-Za-z0-9+/=]+$/.test(value), {
        message: 'must be a Resend signing secret (whsec_…)',
      }),
    TERMII_API_KEY: z.string().default(''),
    TERMII_SENDER_ID: z.string().default(''),
    /** The account's own API base URL, from the Termii dashboard. */
    TERMII_BASE_URL: z.union([z.literal(''), z.url()]).default(''),
    /** The account's secret key: Termii signs its delivery receipts with it. */
    TERMII_SECRET_KEY: z.string().default(''),
    // MOD-10-API-03 (GAP-MOD10-25, PLACEHOLDER): the Authorization value RevenueCat sends with each
    // webhook. Unset, /webhooks/revenuecat answers 503 and accepts nothing.
    REVENUECAT_WEBHOOK_AUTH: z.string().default(''),
    // MOD-10-API-04a (GAP-MOD10-25, PLACEHOLDER): Flutterwave's secret key and webhook hash, and
    // where checkout sends the member back. Unset, web checkout and its webhook answer 503.
    FLUTTERWAVE_SECRET_KEY: z.string().default(''),
    FLUTTERWAVE_WEBHOOK_HASH: z.string().default(''),
    BILLING_WEB_URL: z.string().default(''),
    // MOD-10-API-06 (P-0513, TRX-300 keyed): the trial identity HMAC key, at least 32 characters
    // (P-1130 L1). Required outside local (P-1162); only `local` uses the unkeyed fallback
    // (GAP-MOD10-96). `openssl rand -hex 32`.
    TRIAL_IDENTITY_KEY: z
      .string()
      .default('')
      .refine((v) => v === '' || v.length >= ORIGIN_SECRET_MIN_LENGTH, {
        message: 'TRIAL_IDENTITY_KEY needs at least 32 characters when set',
      }),
    /**
     * Twilio Programmable Messaging (GAP-MOD11-18, TRX-156): the SMS sender when Termii's settings
     * are not set. The Messaging Service is preferred and is the only sender production accepts
     * (the API refuses to start without it there); a plain number is for Twilio's default or
     * trial sender elsewhere. Formats are checked when the sender is built.
     */
    TWILIO_ACCOUNT_SID: z.string().default(''),
    TWILIO_AUTH_TOKEN: z.string().default(''),
    TWILIO_MESSAGING_SERVICE_SID: z.string().default(''),
    TWILIO_FROM_NUMBER: z.string().default(''),
    /**
     * The SIM-swap signal of phone sign-in (rule 15; GAP-MOD03-77). No vendor is chosen: `off`
     * asks nothing; `console` logs each check and finds no swap, for local and staging. Production
     * refuses `console`, and signs nobody in by phone until a vendor adapter exists.
     */
    SIM_SWAP_SIGNAL: z.enum(['off', 'console']).default('off'),
    /**
     * The admin console's origin (`https://<admin host>`), whose host is the passkey relying-party
     * id (WebAuthn, MOD-01 rule 13; GAP-MOD01-01 fixed the host). Empty: the passkey endpoints
     * answer 503 and TOTP stays available.
     */
    ADMIN_CONSOLE_ORIGIN: z
      .string()
      .default('')
      .refine((v) => v === '' || /^https?:\/\/[^/]+$/.test(v), {
        message: 'must be an origin such as https://admin.example.com, with no path',
      }),
    /**
     * The public site's URL, the base of `{link}` in a template preview or test send for a member
     * (MOD-11-API-04b, GAP-MOD11-20), as the worker uses it for delivery. Required outside local
     * (P-1162); empty on `local`, such a part shows `link_base_missing`.
     */
    PUBLIC_SITE_URL: z
      .string()
      .default('')
      .refine((v) => v === '' || URL.canParse(v), { message: 'must be a URL' }),
    /**
     * The API's public origin as vendors call it (MOD-13-API-07, P-0586): Twilio signs the full
     * URL of `/webhooks/twilio-sms`, so the check rebuilds it from this. Empty: that route is off.
     */
    PUBLIC_API_URL: z
      .string()
      .default('')
      .refine((v) => v === '' || URL.canParse(v), { message: 'must be a URL' }),
    /**
     * Member access tokens (MOD-03-API-02, [TR §8.1]): the Ed25519 key pair as PEM, line breaks
     * written as `\n` (`.env.example` has the openssl steps). Set on the host only, never in the
     * repository. Empty on `local`: member sign-in is off and `/v1` routes answer 401 or 503.
     * Required outside local.
     */
    JWT_PRIVATE_KEY: z.string().default(''),
    JWT_PUBLIC_KEY: z.string().default(''),
    /**
     * Google and Apple sign-in (MOD-03-API-06a, GAP-MOD03-28): the audiences an id token may carry.
     * Public values, not secrets. The API never reads the `EXPO_PUBLIC_*` copies the app builds
     * with. A provider with none of its values set refuses every token (401
     * `provider_token_invalid`).
     */
    GOOGLE_OAUTH_WEB_CLIENT_ID: z.string().default(''),
    GOOGLE_OAUTH_IOS_CLIENT_ID: z.string().default(''),
    GOOGLE_OAUTH_ANDROID_CLIENT_ID: z.string().default(''),
    /** Apple's Services ID (the website) and the app's bundle id (iOS). */
    APPLE_SERVICES_ID: z.string().default(''),
    APPLE_APP_BUNDLE_ID: z.string().default(''),
    /**
     * Field encryption of `_enc` columns (TRX-057 as amended, 1MM-ADR-0083). Before production:
     * the local master key, 32 random bytes in base64 (`openssl rand -base64 32`), one per
     * environment, set on the host only. Refused in production, which uses the KMS key below.
     * Empty: `_enc` writes and reads refuse (503), so sign-in factors cannot be enrolled.
     */
    FIELD_ENCRYPTION_KEY: z
      .string()
      .default('')
      .refine((v) => v === '' || Buffer.from(v, 'base64').byteLength === 32, {
        message: 'must be 32 bytes in base64 (openssl rand -base64 32)',
      }),
    /**
     * The key that signs website form tokens (MOD-14-API-05, P-0554, TRX-339): 32 bytes in base64
     * (`openssl rand -base64 32`), set on the host only (an owner item). Empty: outside `local`
     * every website form answers 503 `dependency_unavailable`; `local` uses a fixed development
     * key, never another environment.
     */
    PUBLIC_FORM_TOKEN_KEY: z
      .string()
      .default('')
      .refine((v) => v === '' || Buffer.from(v, 'base64').byteLength === 32, {
        message: 'must be 32 bytes in base64 (openssl rand -base64 32)',
      }),
    /**
     * The breached-password range API (P-0103). Only `local` may point it elsewhere, so a browser
     * test in CI can serve its own range answer instead of calling an outside service from a pull
     * request; every hosted environment uses Pwned Passwords and refuses any other value.
     */
    PWNED_RANGE_URL: z
      .string()
      .default(PWNED_RANGE_URL)
      .refine((v) => /^https?:\/\/[^\s]+\/$/.test(v), {
        message: 'must be a URL ending in /, to which the five-digit prefix is appended',
      }),
    /** AWS, production only (KMS for field encryption; 1MM-ADR-0083). Empty before go-live. */
    AWS_REGION: z.string().default('eu-west-1'),
    AWS_ACCESS_KEY_ID: z.string().default(''),
    AWS_SECRET_ACCESS_KEY: z.string().default(''),
    AWS_KMS_KEY_ID: z.string().default(''),
    /** Sentry project of the API (DEC-003). Empty turns tracing and error reporting off. */
    SENTRY_DSN_API: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? value.trim() : undefined))
      .pipe(z.url().optional()),
    /**
     * Share of requests traced when the caller sent no sampling decision. No source gives the
     * rate; "low" is the recommendation of GAP-MOD00-12, and 0.1 the **Recommendation** of
     * GAP-MOD00-39 (a staging deploy may set 1 to prove the trace).
     */
    SENTRY_TRACES_SAMPLE_RATE: z
      .string()
      .optional()
      .transform((value) => (value?.trim() ? Number(value.trim()) : DEFAULT_TRACES_SAMPLE_RATE))
      .pipe(z.number().min(0).max(1)),
  })
  .superRefine((env, ctx) => {
    // Browsers refuse WebAuthn on a plain-http origin other than localhost (review of #68).
    if (env.APP_ENV !== 'local' && env.ADMIN_CONSOLE_ORIGIN.startsWith('http:')) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_CONSOLE_ORIGIN'],
        message: 'must be https outside local',
      });
    }
    if (env.APP_ENV !== 'local' && env.PUBLIC_SITE_URL.startsWith('http:')) {
      ctx.addIssue({
        code: 'custom',
        path: ['PUBLIC_SITE_URL'],
        message: 'must be https outside local',
      });
    }
    if (env.APP_ENV !== 'local' && env.PWNED_RANGE_URL !== PWNED_RANGE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['PWNED_RANGE_URL'],
        message: `only local may change it; outside local it is ${PWNED_RANGE_URL}`,
      });
    }
    if (env.APP_ENV !== 'local') {
      for (const key of ['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY'] as const) {
        if (!env[key].trim()) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'required outside local: the Ed25519 key pair of member access tokens',
          });
        }
      }
    }
    if (env.APP_ENV === 'production' && env.FIELD_ENCRYPTION_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['FIELD_ENCRYPTION_KEY'],
        message: 'refused in production: field data keys are wrapped by KMS (AWS_KMS_KEY_ID)',
      });
    }
    if (env.APP_ENV === 'production' && env.SIM_SWAP_SIGNAL !== 'off') {
      ctx.addIssue({
        code: 'custom',
        path: ['SIM_SWAP_SIGNAL'],
        message:
          'refused in production: only a SIM-swap vendor turns phone sign-in on (GAP-MOD03-77)',
      });
    }
    if (env.APP_ENV !== 'local') {
      for (const key of Object.keys(LOCAL_BUCKETS) as (keyof typeof LOCAL_BUCKETS)[]) {
        if (!env[key].trim()) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'required outside local: the bucket name (no default name on a hosted API)',
          });
        }
      }
    }
    if (env.APP_ENV !== 'local' && env.ORIGIN_SHARED_SECRET.length < ORIGIN_SECRET_MIN_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        path: ['ORIGIN_SHARED_SECRET'],
        message: `required outside local, at least ${ORIGIN_SECRET_MIN_LENGTH} characters (openssl rand -hex 32)`,
      });
    }
    // P-1162 (TRX-936): the hosted settings, named one by one (never their values).
    if (env.APP_ENV !== 'local') {
      for (const [key, reason] of Object.entries(REQUIRED_OUTSIDE_LOCAL) as [
        keyof typeof REQUIRED_OUTSIDE_LOCAL,
        string,
      ][]) {
        if (!env[key].trim()) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `required outside local: ${reason}`,
          });
        }
      }
      if (!env.R2_ACCOUNT_ID.trim() && !env.R2_ENDPOINT) {
        ctx.addIssue({
          code: 'custom',
          path: ['R2_ACCOUNT_ID'],
          message: 'required outside local (or R2_ENDPOINT): the account of the media token',
        });
      }
      // A field key source before production (1MM-ADR-0083): without one every `_enc` read and
      // write answers 503, and with it e-mail sign-up, sign-in codes and password reset. The local
      // master key, or KMS when it is being proven there. Production (KMS only) is #559's.
      const kmsMissing = KMS_SETTINGS.filter((key) => !env[key].trim());
      if (env.APP_ENV !== 'production' && !env.FIELD_ENCRYPTION_KEY && kmsMissing.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['FIELD_ENCRYPTION_KEY'],
          message:
            'required outside local (or the AWS KMS settings): every _enc read and write refuses without a field key',
        });
      }
    }
  })
  .transform((env) => {
    if (env.APP_ENV !== 'local') return env;
    const named = { ...env };
    for (const key of Object.keys(LOCAL_BUCKETS) as (keyof typeof LOCAL_BUCKETS)[]) {
      if (!named[key].trim()) named[key] = LOCAL_BUCKETS[key];
    }
    return named;
  });

export type Env = z.infer<typeof EnvSchema>;

export const loadEnv = (source: Record<string, string | undefined> = process.env): Env => {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(
      `Invalid environment. Check .env.development against .env.example:\n${lines.join('\n')}`,
    );
  }
  return parsed.data;
};
