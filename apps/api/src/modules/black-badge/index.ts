// MOD-06 Black Badge verification. Each task adds its own block of exports.

// MOD-06-API-03: the phone step (B1, B2).
export { createPhoneStep, type PhoneStep, type PhoneStepDeps } from './application/phone-step';
export type {
  BadgeCodeSender,
  BadgeTracking,
  NumberTypeLookup,
  PendingPhones,
  PhoneStepStore,
} from './application/phone-step-ports';
export { placeholderNumberLookup } from './infrastructure/number-lookup';
export { redisPendingPhones } from './infrastructure/pending-phones';
export { postgresPhoneStepStore } from './infrastructure/phone-step-store';
export { mountPhoneStepRoutes, type PhoneStepRoutesDeps } from './http/phone-step-routes';
