// @1minitman/billing: server-only billing code shared by the API and the worker (MOD-10). It holds
// vendor clients that take secret keys, so no client app (mobile, web, site, admin) may depend on
// it; check:client-bundles fails any bundle that names a server-only setting.

export {
  createFlutterwaveChargebacks,
  createFlutterwaveClient,
  createFlutterwaveRefunds,
  environmentOfKey,
  FLUTTERWAVE_TIMEOUT_MS,
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
  mismatchOf,
  parseVerified,
  refundStateOf,
  type RefundState,
  toCents,
  type Chargeback,
  type FlutterwaveChargebacks,
  type FlutterwaveClient,
  type FlutterwaveEnvironment,
  type FlutterwaveRefunds,
  type PaymentChangeKind,
  type PaymentLinkInput,
  type PendingPayment,
  type VerifiedPayment,
} from './flutterwave/client';
export {
  createFlutterwaveSubscriptionControl,
  FlutterwaveUncheckedError,
  type FlutterwaveSubscriptionControl,
} from './flutterwave/subscription-control';
export { prorate, type Proration, type ProrationInput } from './proration';
export {
  createRevenueCatClient,
  createRevenueCatRefunds,
  parseSubscriber,
  RevenueCatQueryError,
  REVENUECAT_TIMEOUT_MS,
  RevenueCatUnavailableError,
  type ProviderPurchase,
  type ProviderSubscriber,
  type ProviderSubscription,
  type RevenueCatClient,
  type RevenueCatRefunds,
} from './revenuecat/client';
export {
  eventOf,
  LIVE_STATUSES,
  pausedOf,
  statusOf,
  transactionKindOf,
  type PreviousSubscription,
} from './revenuecat/mapping';
export {
  TRIAL_IDENTITY_CONTEXT,
  trialIdentityKey,
  type TrialIdentitySettings,
} from './trial-identity';
// P-1005 (TRX-781): a client timeout may be a reader of its remote_config key.
export { timeoutFor, type TimeoutOption } from './timeout';
