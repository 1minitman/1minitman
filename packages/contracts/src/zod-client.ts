import { z } from 'zod';

/**
 * The client stand-in for `@hono/zod-openapi` (P-1101, survey P-1097 item 6c). The schemas import
 * `z` from `@hono/zod-openapi` so the API and the generator can read their `.openapi(...)`
 * metadata; that package brings Hono and zod-to-openapi with it. A client only parses with the
 * schemas, so its bundler resolves `@hono/zod-openapi` (imported from this package) to this file:
 * the same zod, with `.openapi(...)` kept as a call that returns the schema unchanged. The API,
 * the generator and the tests keep the real package. Only `z` is offered: routes
 * (`createRoute`) are server code and never reach a client.
 */
type WithOpenapi = { openapi?: (...args: unknown[]) => unknown };
const prototype = z.ZodType.prototype as unknown as WithOpenapi;
if (typeof prototype.openapi === 'undefined') {
  prototype.openapi = function openapi(this: unknown) {
    return this;
  };
}

export { z };
