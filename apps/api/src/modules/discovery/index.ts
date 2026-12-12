// MOD-07 discovery. Each task adds its own block of exports.

// MOD-07-API-07 (P-0433, TRX-236): D2 status.
export {
  blockedNoteCode,
  effectivePresence,
  INVISIBLE_ENTITLEMENT,
  INVISIBLE_UPSELL,
  PRESENCE_VALUES,
  type MemberStatus,
  type MemberStatusView,
  type Presence,
} from './domain/status';
export {
  createMemberStatus,
  type MemberStatusDeps,
  type MemberStatusService,
  type StatusStore,
} from './application/status';
export { postgresStatusStore } from './infrastructure/status-store';
export { mountStatusRoutes, type StatusRoutesDeps } from './http/status-routes';
