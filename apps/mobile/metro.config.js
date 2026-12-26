const { getDefaultConfig } = require('expo/metro-config');
const { withSentryConfig } = require('@sentry/react-native/metro');
const { withNativeWind } = require('nativewind/metro');

// Expo configures Metro for the pnpm workspace on its own (watch folders, hoisted modules).
const config = getDefaultConfig(__dirname);

// P-1101 (survey P-1097 item 6c): Sentry's web-only replay and feedback modules are empty on
// iOS and Android (the app uses neither); server-only parts of @sentry/core are left out too.
// Options come from code (lib/sentry.ts), not a sentry.options.json file.
const sentry = withSentryConfig(config, {
  includeWebReplay: false,
  includeWebFeedback: false,
  optionsFile: false,
});

// P-1101 (survey P-1097 item 6c): the shared schemas import `z` from `@hono/zod-openapi` for the
// API's OpenAPI metadata; in the app that import is the contracts' client entry instead (plain
// zod, `.openapi()` a no-op), so Hono and zod-to-openapi stay out of the bundle.
const ZOD_CLIENT = require.resolve('@1minitman/contracts/zod-client');
const resolveRequest = sentry.resolver.resolveRequest;
sentry.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@hono/zod-openapi') return { type: 'sourceFile', filePath: ZOD_CLIENT };
  return resolveRequest
    ? resolveRequest(context, moduleName, platform)
    : context.resolveRequest(context, moduleName, platform);
};

module.exports = withNativeWind(sentry, { input: './src/global.css' });
