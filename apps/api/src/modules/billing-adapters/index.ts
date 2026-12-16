// MOD-10-API-09 (P-0522, TRX-310): MOD-10's real adapters behind other modules' ports. Wired by
// whichever of each port's branch and P-0522 lands second (api-coordinator, 14 Dec 2026).
export {
  billingBadgePayment,
  billingCreditPort,
  billingEnvironmentsFor,
  billingPort,
  erasureBillingPort,
} from './adapters';
export type {
  BadgePayment,
  BadgeRefundView,
  BillingPort,
  CreditPort,
  CreditWindow,
  ErasureBillingPort,
  PaidBadgeTransaction,
  RefundState,
} from './ports';
