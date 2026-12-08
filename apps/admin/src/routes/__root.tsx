import type { QueryClient } from '@tanstack/react-query';
import { Outlet, createRootRouteWithContext, useLocation } from '@tanstack/react-router';
import { requireSignedIn } from '../lib/guard';
import { isPreAuth, needsSession } from '../lib/session-redirect';
import { AppShell } from '../shell/app-shell';
import { NotFound } from '../shell/not-found';
import { RouteError } from '../shell/route-error';

// Admin spec A02: sign-in, invite, setup and signed-out pages have no shell; everything else
// is a signed-in page inside it.
const Root = () => {
  const bare = useLocation({ select: (location) => isPreAuth(location.pathname) });
  return bare ? (
    <Outlet />
  ) : (
    <AppShell>
      <Outlet />
    </AppShell>
  );
};

const RootError = ({ error }: { error: unknown }) => {
  const bare = useLocation({ select: (location) => isPreAuth(location.pathname) });
  return bare ? (
    <main id="main" className="mx-auto max-w-xl p-6">
      <RouteError error={error} />
    </main>
  ) : (
    <AppShell>
      <RouteError error={error} />
    </AppShell>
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
