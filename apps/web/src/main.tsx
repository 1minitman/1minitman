import { initTheme } from '@1minitman/ui-web';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { ErrorBoundary } from './components/error-boundary';
import { env } from './lib/env';
import { t } from './lib/i18n';
import { initTelemetry } from './lib/telemetry';
import './styles.css';

initTelemetry({ dsn: env.sentryDsn, environment: env.appEnv, release: env.release });
initTheme();
// The tab title until the first page sets its own, in the active locale (P-1090).
document.title = t('web.title');
const queryClient = new QueryClient();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
