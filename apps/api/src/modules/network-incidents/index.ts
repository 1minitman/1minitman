// MOD-17-API-05 (P-0656, TRX-437): the security incidents register on `/admin/v1`.
export type {
  IncidentActor,
  Incidents,
  IncidentView,
  VersionedIncident,
} from './application/ports';
export {
  BREACH_CLOCK_HOURS,
  breachClock,
  INCIDENTS_PERMISSION,
  isOpenIncident,
  OPEN_INCIDENT_STATUSES,
  statusMayMove,
} from './domain/incidents';
export { mountIncidentRoutes, type IncidentRoutesDeps } from './http/incident-routes';
export { linkView as incidentLinkView, postgresIncidents } from './infrastructure/incident-store';
