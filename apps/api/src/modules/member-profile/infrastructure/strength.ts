// MOD-04-API-01: profile strength lives in `@1minitman/db` (shared with the worker's
// `media.process`, MOD-04-WRK-01); re-exported here for the API's callers.
export { recomputeProfileStrength } from '@1minitman/db';
