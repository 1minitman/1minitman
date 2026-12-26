import type { Context, MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import { problemResponse } from '../../../platform/http/problem';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  checkRateLimit,
  rateLimit,
  resolveSubject,
  type RateLimits,
} from '../../../platform/rate-limit';
import { websiteFormGuard, type SiteConfig } from '../../platform-config';
import { stripHtmlDeep } from '../domain/strip-html';
import type { FormTokens } from '../domain/token';

// The public form pipeline (MOD-14 plan rules 13 and 14; MOD-14-API-05, P-0554, TRX-339; rulings
// R24, R25). Every website form route runs it before its own work, in this order:
//   1. the maintenance gate: 503 `maintenance` with Retry-After, unless the form is in
//      `site_settings.maintenance.exempt_forms` (the safety report) [OD-32];
//   2. `Content-Type: application/json`, else 415 `unsupported_media_type` [WEB §5.10];
//   3. the browser's `Origin` among CORS_ALLOWED_ORIGINS, else 403 `csrf_failed` (THR-49);
//   4. a form with its own cap (`FORM_POLICIES`, P-1051) counts it first; then `public.forms`, 10
//      an hour per caller over every form, counted on the hashed address (429 `rate_limited`); a
//      form refused by its own cap does not use the shared allowance. A form that opts in with `overLimit: 'flag'` (the safety report) is never refused here: the
//      request goes on flagged (`overFormLimit(c)`), so a report is held, never lost (P-0565,
//      TRX-350; coordinator, 15 Dec 2026);
//   5. `Idempotency-Key`, required; a replay answers the first result (TRX-012);
//   6. the honeypot: filled, a 202 that looks accepted and writes nothing (coordinator, 15 Dec 2026);
//   7. the form token: missing 422, forged or for another form 404 `not_found`, too old 410
//      `expired`, sent sooner than `forms.min_submit_seconds` after it was issued 409 `cooldown`
//      with `until` (STD-13's [WEB §5.10] mapping);
//   8. HTML stripped from every text field before the route reads the body.
// The body size cap (64 KiB on /public/v1) is the surface's, before any of this (BODY_LIMITS).
// No CAPTCHA (plan rule 13; RES-01: Turnstile not used).

/**
 * P-1051 (TRX-827): each website form's own cap per caller address, besides `public.forms`, which
 * stays the overall cap: both apply. Counted on the form's submission and its uploads, not on the
 * token routes (confirmations, preferences). The safety report has none: it is never refused for
 * volume, only flagged.
 */
export const FORM_POLICIES: Readonly<Record<string, string>> = {
  contact: 'public.forms.contact',
  investor_contact: 'public.forms.investor_contact',
  careers_apply: 'public.forms.careers_apply',
  story_submission: 'public.forms.story_submission',
  newsletter: 'public.forms.newsletter',
  waitlist: 'public.forms.waitlist',
};

/** The envelope fields every public form body carries (MOD-14 plan §4.4). */
export const FORM_TOKEN_FIELD = 'form_token';
export const HONEYPOT_FIELD = 'honeypot';

export interface FormTimings {
  minSubmitSeconds: number;
  tokenTtlSeconds: number;
}

export interface PublicFormDeps {
  siteConfig: SiteConfig;
  rateLimits: RateLimits;
  idempotency: IdempotencyStore;
  /** CORS_ALLOWED_ORIGINS: the website's origins. */
  allowedOrigins: readonly string[];
  /** Null when PUBLIC_FORM_TOKEN_KEY is not set outside `local`: every form answers 503. */
  tokens: FormTokens | null;
  /** `forms.min_submit_seconds` and `forms.token_ttl_seconds`, read on each request. */
  timings: () => Promise<FormTimings>;
  now?: () => number;
}

export interface PublicFormOptions {
  /**
   * The honeypot's silent body: shaped like the form's real answer (a `W-…` or `SR-…`
   * reference; the newsletter's `{status: 'submitted'}`; an upload's presign), so a bot cannot
   * tell them apart. It gets the submitted fields, for an answer that echoes them (uploads).
   */
  decoy: (
    fields: Record<string, unknown>,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The decoy's status: the real answer's. 202 unless set (uploads answer 201; P-0562). */
  decoyStatus?: 201 | 202;
  /**
   * Over `public.forms`: `refuse` (the default) answers 429 (or 423 in a lockout); `flag` lets the
   * request through and marks it (`overFormLimit(c)`), for a form that must never fall silent.
   */
  overLimit?: 'refuse' | 'flag';
}

/** Requests that went over `public.forms` on a form with `overLimit: 'flag'`. */
const flagged = new WeakSet<Request>();

/** Whether this request went over `public.forms` and was let through flagged. */
export const overFormLimit = (c: Context<AppEnv>): boolean => flagged.has(c.req.raw);

/**
 * `public.forms` for a form that is never refused for volume: counted as `rateLimit` counts it, the
 * same answer when the limiter is down (DEC-002), but over the limit or locked out the request goes
 * on flagged. No limit headers then: the caller is not told it was flagged.
 */
const flagOverLimit = (rateLimits: RateLimits, policyKey: string) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const policy = rateLimits.policies.get(policyKey);
    let subject = 'unused';
    if (policy?.isActive) {
      const resolved = resolveSubject(policy, c);
      if (resolved === undefined) {
        throw new Error(`rate-limit policy ${policyKey} (scope ${policy.scope}) has no subject`);
      }
      subject = resolved;
    }
    const check = await checkRateLimit(rateLimits, policyKey, subject, c.get('logger'));
    switch (check.outcome) {
      case 'unavailable':
        if (check.refuse) return problemResponse(c, 'dependency_unavailable');
        break;
      case 'allowed':
        c.header('RateLimit-Limit', String(check.policy.maxRequests));
        c.header('RateLimit-Remaining', String(check.remaining));
        break;
      case 'limited':
      case 'locked':
        flagged.add(c.req.raw);
        break;
      case 'skipped':
        break;
    }
    await next();
  });

const isJson = (contentType: string | undefined) =>
  contentType !== undefined &&
  contentType.split(';')[0]!.trim().toLowerCase() === 'application/json';

/** The form checks after the limits: honeypot, token, timing, then HTML stripped. */
const formChecks = (deps: PublicFormDeps, form: string, options: PublicFormOptions) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (!deps.tokens) throw new ProblemError('dependency_unavailable');
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      throw new ProblemError('bad_request', { detail: 'The body is not JSON.' });
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProblemError('bad_request', { detail: 'The body is not a JSON object.' });
    }
    const fields = body as Record<string, unknown>;
    const honeypot = fields[HONEYPOT_FIELD];
    if (typeof honeypot === 'string' && honeypot !== '') {
      c.header('Cache-Control', 'no-store');
      return c.json(await options.decoy(fields), options.decoyStatus ?? 202);
    }
    const token = fields[FORM_TOKEN_FIELD];
    if (typeof token !== 'string' || token === '') {
      throw new ProblemError('validation', {
        errors: [
          { path: FORM_TOKEN_FIELD, code: 'required', message: 'The form token is missing' },
        ],
      });
    }
    const now = (deps.now ?? Date.now)();
    const { minSubmitSeconds, tokenTtlSeconds } = await deps.timings();
    const check = deps.tokens.check(token, form, tokenTtlSeconds, now);
    if (!check.ok) throw new ProblemError(check.reason === 'expired' ? 'expired' : 'not_found');
    const ready = check.issuedAt + minSubmitSeconds * 1000;
    if (now < ready) {
      throw new ProblemError('cooldown', {
        until: new Date(ready).toISOString(),
        retry_after_seconds: Math.ceil((ready - now) / 1000),
      });
    }
    const clean = stripHtmlDeep(fields, new Set([FORM_TOKEN_FIELD]));
    // The route's validator reads the cached text: it sees the stripped body.
    // Hono keeps the body promise in `bodyCache` though its type names the resolved value.
    c.req.bodyCache = { text: Promise.resolve(JSON.stringify(clean)) as unknown as string };
    await next();
  });

type TokenPipelineDeps = Pick<
  PublicFormDeps,
  'siteConfig' | 'rateLimits' | 'idempotency' | 'allowedOrigins'
>;

/** A limit counted as `overLimit` says: refused (the default) or let through flagged. */
const formLimit = (
  rateLimits: RateLimits,
  policyKey: string,
  options: Pick<PublicFormOptions, 'overLimit'>,
) =>
  options.overLimit === 'flag'
    ? flagOverLimit(rateLimits, policyKey)
    : rateLimit(rateLimits, policyKey);

/** Steps 1 to 5; `ownPolicy`, when given, is counted before `public.forms`. */
const limitedPipeline = (
  deps: TokenPipelineDeps,
  form: string,
  options: Pick<PublicFormOptions, 'overLimit'>,
  ownPolicy: string | undefined,
): MiddlewareHandler<AppEnv>[] => [
  websiteFormGuard(deps.siteConfig, form),
  createMiddleware<AppEnv>(async (c, next) => {
    if (!isJson(c.req.header('content-type'))) throw new ProblemError('unsupported_media_type');
    const origin = c.req.header('origin');
    if (origin === undefined || !deps.allowedOrigins.includes(origin)) {
      throw new ProblemError('csrf_failed');
    }
    c.header('Cache-Control', 'no-store');
    await next();
  }),
  ...(ownPolicy === undefined ? [] : [formLimit(deps.rateLimits, ownPolicy, options)]),
  formLimit(deps.rateLimits, 'public.forms', options),
  idempotent(deps.idempotency),
];

/**
 * Steps 1 to 5 alone, for the routes a website page calls with a token it already holds (the
 * newsletter's confirm, preferences and unsubscribe, MOD-11-API-07): no form token or honeypot.
 */
export const publicTokenPipeline = (
  deps: TokenPipelineDeps,
  form: string,
  options: Pick<PublicFormOptions, 'overLimit'> = {},
): MiddlewareHandler<AppEnv>[] => limitedPipeline(deps, form, options, undefined);

/**
 * The middleware a website form route attaches before its handler:
 *   router.use('/contact', ...publicFormPipeline(deps, 'contact', { decoy }))
 */
export const publicFormPipeline = (
  deps: PublicFormDeps,
  form: string,
  options: PublicFormOptions,
): MiddlewareHandler<AppEnv>[] => [
  ...limitedPipeline(deps, form, options, FORM_POLICIES[form]),
  formChecks(deps, form, options),
];
