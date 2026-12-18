// MOD-15-API-08 (P-0620, TRX-427): the public waitlist join and confirmation ([WEB W25], rule 18),
// through migration 0200's functions. The admin invites, launch notice and lists are P-0645.

export {
  mountWaitlistRoutes,
  WAITLIST_FORM,
  type WaitlistRoutesDeps,
} from './http/waitlist-routes';
export {
  CONFIRM_TEMPLATE,
  CONSENT_KEY,
  IDENTIFIER_COLUMN,
  TOKEN_COLUMN,
  postgresWaitlistStore,
  type WaitlistJoin,
  type WaitlistStore,
  type WaitlistStoreDeps,
} from './infrastructure/waitlist-store';
