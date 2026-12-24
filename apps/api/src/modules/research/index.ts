// A35 research (MOD-18-API-06, P-0954).
export {
  ANALYTICS_READ,
  RESEARCH_MANAGE,
  type Research,
  type ResearchActor,
} from './application/research';
export { mountResearchRoutes, type ResearchRoutesDeps } from './http/research-routes';
export { postgresResearch } from './infrastructure/research-store';
