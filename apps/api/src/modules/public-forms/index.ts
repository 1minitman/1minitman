// The public form pipeline and its token (MOD-14-API-05, P-0554; TRX-339; rulings R24, R25).
// MOD-11 (W36 newsletter), MOD-14 (contact, safety report), MOD-15 and MOD-16 forms reuse it.
import type { Environment } from '@1minitman/contracts';
import { createFormTokens, LOCAL_FORM_TOKEN_KEY, type FormTokens } from './domain/token';

export { stripHtml, stripHtmlDeep } from './domain/strip-html';
export { createFormTokens, LOCAL_FORM_TOKEN_KEY } from './domain/token';
export type { FormTokens, TokenCheck } from './domain/token';
export {
  FORM_POLICIES,
  FORM_TOKEN_FIELD,
  HONEYPOT_FIELD,
  overFormLimit,
  publicFormPipeline,
  publicTokenPipeline,
  type FormTimings,
  type PublicFormDeps,
  type PublicFormOptions,
} from './http/pipeline';
export { mountFormTokenRoute } from './http/token-route';

/** The config keys of the two timings (migration 0153) and their seeded defaults. */
export const FORM_TIMING_KEYS = {
  minSubmitSeconds: ['forms.min_submit_seconds', 3],
  tokenTtlSeconds: ['forms.token_ttl_seconds', 3600],
} as const;

/** The seeded defaults, for a surface built without the config (tests, the document emitter). */
export const unwiredFormTimings = () =>
  Promise.resolve({
    minSubmitSeconds: FORM_TIMING_KEYS.minSubmitSeconds[1],
    tokenTtlSeconds: FORM_TIMING_KEYS.tokenTtlSeconds[1],
  });

/**
 * The signer for this environment: PUBLIC_FORM_TOKEN_KEY when set; the fixed development key in
 * `local` only; otherwise null, so every form answers 503 until the owner sets the key.
 */
export const formTokensFor = (appEnv: Environment, key: string): FormTokens | null => {
  if (key !== '') return createFormTokens(key);
  return appEnv === 'local' ? createFormTokens(LOCAL_FORM_TOKEN_KEY) : null;
};
