import { initTheme } from '@1minitman/ui-web';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { ErrorBoundary } from './components/error-boundary';
import { env } from './lib/env';
import { initTelemetry } from './lib/telemetry';
import './styles.css';

initTelemetry({ dsn: env.sentryDsn, environment: env.appEnv, release: env.release });
initTheme();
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
