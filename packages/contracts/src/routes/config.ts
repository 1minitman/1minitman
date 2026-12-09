import { createRoute } from '@hono/zod-openapi';
import { ConfigBootstrapSchema, ConfigQuerySchema } from '../schemas/config';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The config bootstrap (MOD-02-API-02; TRX-035, TRX-128, TRX-132).

export const memberConfigRoute = createRoute({
  method: 'get',
  path: '/config',
  tags: ['Config'],
  summary: 'Everything a client needs before sign-in',
  description:
    'The first call of the app and the billing web app, before consent. `update.state` compares ' +
    '`version` with the newest `app_versions` row in effect for the platform: below ' +
    '`min_supported` is `required`, below `latest` is `recommended` (rule 10). With ' +
    "`os_version` below the build's `min_os_version`, a required update is `os_unsupported` " +
    '(it cannot be installed) and a recommended one is `none` (TRX-132); `web` is always ' +
    '`none`. `maintenance` is the active window for the platform, or null (rule 11). `config` ' +
    'holds the public remote-config keys that are set (rules 1, 2); `flags` every flag, ' +
    'evaluated by the API (TRX-128); `locales` the app languages switched on. `i18n` is the ' +
    'published catalogue version per locale (`GET /v1/i18n/{locale}`). Edge-cached for 60 s.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: ConfigQuerySchema },
  responses: {
    ...problemResponses('validation', 'dependency_unavailable'),
    200: {
      description: 'The bootstrap.',
      content: { 'application/json': { schema: ConfigBootstrapSchema } },
    },
  },
});
