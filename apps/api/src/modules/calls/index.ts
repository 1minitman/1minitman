// Public face of the module: other code imports from here, never from inner folders.
// MOD-08-API-11 (P-0475, TRX-270): the calls contract stub. Calls are deferred [OD-20]; the five
// routes answer 404 `feature_disabled` while `calls.enabled` is off and until `MOD-08-API-D1` wires
// the call service.
export type {
  Call,
  CallFeedbackRequest,
  CallJoin,
  CallService,
  CallStartRequest,
} from './application/ports';
export {
  CALL_PATHS,
  CALLS_FLAG,
  CALLS_USER_POLICY,
  mountCallRoutes,
  type CallRoutesDeps,
} from './http/routes';
