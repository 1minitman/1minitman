// The website newsletter (MOD-11-API-07, P-0559; TRX-344; [WEB W36]): sign-up on the public form
// pipeline (MOD-14-API-05, rulings R24 and R25), then confirm, preferences and unsubscribe by token.
export { addressHash, looksLikeAddress, newToken, textHash, tokenHash } from './domain/tokens';
export { mountNewsletterRoutes, NEWSLETTER_FORM } from './http/newsletter-routes';
export type { NewsletterRoutesDeps } from './http/newsletter-routes';
export {
  CONFIRM_TEMPLATE,
  CONSENT_KEY,
  EMAIL_COLUMN,
  postgresNewsletterStore,
  RECIPIENT_COLUMN,
  TOKEN_COLUMN,
} from './infrastructure/newsletter-store';
export type {
  NewsletterSettings,
  NewsletterSignup,
  NewsletterState,
  NewsletterStore,
  NewsletterStoreDeps,
} from './infrastructure/newsletter-store';

/** The config keys of the two timings (0007, 0033) and their seeded values. */
export const NEWSLETTER_SETTING_KEYS = {
  resendHours: ['newsletter.confirm_resend_hours', 24],
  confirmDays: ['newsletter.unconfirmed_purge_days', 7],
} as const;
