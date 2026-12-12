// MOD-07-API-08 (P-0434): Spotlight's member and admin routes.
export {
  ADMIN_TURN_CHANGES,
  SPOTLIGHT_BLACK_BADGE_UPSELL,
  SPOTLIGHT_ENTITLEMENT,
  SPOTLIGHT_PERMISSION,
  SPOTLIGHT_PREMIUM_UPSELL,
  spotlightUpsell,
  turnAuditAction,
  type AdminTurnChange,
} from './domain/spotlight';
export {
  createSpotlightMember,
  type SpotlightMember,
  type SpotlightMemberService,
  type SpotlightMemberStore,
  type SpotlightTurnView,
} from './application/spotlight';
export type {
  AdminSpotlightTurn,
  SpotlightAdminStore,
  SpotlightScopeTarget,
  TurnChangeResult,
} from './application/admin';
export {
  postgresSpotlightAdmin,
  postgresSpotlightMember,
} from './infrastructure/postgres-spotlight';
export {
  mountSpotlightAdminRoutes,
  mountSpotlightMemberRoutes,
  type SpotlightAdminDeps,
} from './http/routes';
