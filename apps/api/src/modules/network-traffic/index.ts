// MOD-17-API-03a (P-0844, TRX-618): the network reads (rollups, samples, top) on `/admin/v1`.
export { bucketFor, MAX_RANGE_DAYS_KEY, rangeProblem, type Bucket } from './domain/traffic';
export { mountTrafficRoutes, type TrafficRoutesDeps } from './http/traffic-routes';
export { createTrafficStore, type TrafficStore } from './infrastructure/traffic-store';
