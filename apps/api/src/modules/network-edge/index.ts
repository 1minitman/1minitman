// GAP-MOD17-02 (P-1474; TRX-089): A32 Aggregates' edge traffic, read live from Cloudflare behind a
// read-only port.
export {
  EdgeTrafficUnavailableError,
  type EdgeTrafficAnswer,
  type EdgeTrafficReader,
  type EdgeTrafficRequest,
  type RawEdgeRow,
} from './application/ports';
export {
  createEdgeTrafficReads,
  EDGE_READ_TIMEOUT_MS,
  type EdgeTrafficReads,
  type EdgeTrafficReadsDeps,
} from './application/edge-traffic-reads';
export { edgeRows, OTHER, routeTemplateMatcher, UNKNOWN_COUNTRY } from './domain/edge-traffic';
export { mountEdgeTrafficRoutes, type EdgeTrafficRoutesDeps } from './http/edge-traffic-routes';
export {
  edgeTrafficReaderFromProcess,
  PLACEHOLDER_EDGE_SAMPLE,
  placeholderEdgeTrafficReader,
} from './infrastructure/placeholder-edge';
