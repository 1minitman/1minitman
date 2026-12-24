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

// MOD-15-API-08b (P-0645, TRX-428): the waitlist in the admin console ([ADM A29], rule 19).
export { mountWaitlistAdminRoutes, type WaitlistAdminDeps } from './http/waitlist-admin-routes';
export {
  createWaitlistAdminStore,
  INVITE_DAYS_KEY,
  registerWaitlistExecutors,
  WAITLIST_EXPORT_ACTION,
  WAITLIST_EXPORT_KIND,
  WAITLIST_EXPORT_MODULE,
  WAITLIST_LAUNCH_ACTION,
  waitlistExportExecutor,
  waitlistLaunchExecutor,
  type WaitlistAdminStore,
} from './infrastructure/waitlist-admin';
