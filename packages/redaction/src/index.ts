/**
 * One rule for what may be logged or reported, for every runtime (GAP-MOD00-57). Nothing here
 * reads a setting or needs a server: the same code runs in the API, the worker, a browser and
 * the member app.
 */
export { endsSafely, isReportSensitiveKey, isSensitiveKey, REDACTED } from './keys';
export { redactFields, redactText } from './log';
export {
  driverCode,
  DRIVER_ERROR_NAMES,
  errorSummary,
  FAILED_QUERY_PREFIX,
  framesOnly,
  isQueryError,
  type ErrorSummary,
} from './errors';
export { scrubDeep, scrubText, type ScrubTextOptions } from './report';
