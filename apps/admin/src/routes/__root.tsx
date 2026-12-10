import { ToastProvider } from '@1minitman/ui-web';
import type { QueryClient } from '@tanstack/react-query';
import { Outlet, createRootRouteWithContext, useLocation } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { SessionWatch } from '../auth/session-watch';
import { StepUpProvider } from '../auth/step-up';
import { requireSignedIn } from '../lib/guard';
import { t } from '../lib/i18n';
import { isPreAuth, needsSession } from '../lib/session-redirect';
import { AppShell } from '../shell/app-shell';
import { NotFound } from '../shell/not-found';
import { RouteError } from '../shell/route-error';

// Admin spec A02: sign-in, invite, setup and signed-out pages have no shell; everything else
// is a signed-in page inside it.
/**
 * What every signed-in page has around it (admin spec A03): result toasts, "Confirm it's you"
 * for an action that needs a fresh check, and the watch on the session (keep-alive, the idle
 * warning and lock, the stream). The component gallery has no session, so it gets none of it.
 */
const SignedIn = ({ children }: { children: ReactNode }) => {
  const session = useLocation({ select: (location) => needsSession(location.pathname) });
  if (!session) return <AppShell>{children}</AppShell>;
  return (
    <ToastProvider
      labels={{ region: t('admin.common.notifications'), dismiss: t('admin.common.dismiss') }}
    >
      <StepUpProvider>
        <AppShell session>{children}</AppShell>
        <SessionWatch />
      </StepUpProvider>
    </ToastProvider>
  );
};

const Root = () => {
  const bare = useLocation({ select: (location) => isPreAuth(location.pathname) });
  return bare ? (
    <Outlet />
  ) : (
    <SignedIn>
      <Outlet />
    </SignedIn>
  );
};

const RootError = ({ error }: { error: unknown }) => {
  const bare = useLocation({ select: (location) => isPreAuth(location.pathname) });
  return bare ? (
    <main id="main" className="mx-auto max-w-xl p-6">
      <RouteError error={error} />
    </main>
  ) : (
    <SignedIn>
      <RouteError error={error} />
    </SignedIn>
  );
};

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  beforeLoad: async ({ context, location }) => {
    if (!needsSession(location.pathname)) return;
    await requireSignedIn(context.queryClient, location.pathname + location.searchStr);
  },
  component: Root,
  // A page that fails keeps the shell around it.
  errorComponent: RootError,
  notFoundComponent: NotFound,
});
