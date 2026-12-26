import { initDensity, initTheme } from '@1minitman/ui-web';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createRouter } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { onSessionRedirect } from './lib/api';
import { env } from './lib/env';
import { forgetSessionData } from './lib/session';
import { initTelemetry } from './lib/telemetry';
import { routeTree } from './routeTree.gen';
import './styles.css';

// P-1088: error reporting first, so an error while the console starts is reported too. Without
// `VITE_ADMIN_SENTRY_DSN` nothing is loaded.
initTelemetry({ dsn: env.sentryDsn, environment: env.appEnv, release: env.release });
initTheme();
initDensity();

const queryClient = new QueryClient();
const router = createRouter({ routeTree, context: { queryClient }, defaultPreload: 'intent' });

onSessionRedirect(({ to, next, reason }) => {
  // The session is over or unfinished: forget what was cached about it, then go.
  forgetSessionData(queryClient);
  void router.navigate({
    to,
    search: { ...(next ? { next } : {}), ...(reason ? { reason } : {}) },
  });
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
