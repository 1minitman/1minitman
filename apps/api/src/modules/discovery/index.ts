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

// P-0437 (TRX-238): the live presence writer on the socket heartbeat.
export {
  createPresenceWriter,
  isActiveNow,
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  type LivePresenceStore,
  type PreferenceSource,
  type PresenceWriter,
} from './application/presence';
export {
  postgresPreferenceSource,
  presencePrefKey,
  redisLivePresence,
} from './infrastructure/presence-store';
