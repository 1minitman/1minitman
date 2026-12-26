import { useGlobalSearchParams, usePathname, useRouter, useSegments } from 'expo-router';
import { useEffect } from 'react';
import { hasStarted, hrefOf, isPublicRoute, keepPendingLink } from '@/lib/cold-start';
import { useSessionStore } from '@/stores/session';

/**
 * P-1045 (TRX-821): before the start-up has run, a route reached by a link goes to the entry
 * (which keeps the link and continues there); after it, a signed-out device on a route that
 * needs a session goes to the entry too, which sends it to sign in.
 */
export const ColdStartGuard = () => {
  const pathname = usePathname();
  const segments = useSegments();
  const params = useGlobalSearchParams();
  const router = useRouter();
  const member = useSessionStore((state) => state.member);

  useEffect(() => {
    if (pathname === '/') return;
    if (!hasStarted()) {
      keepPendingLink(hrefOf(pathname, params));
      router.replace('/');
      return;
    }
    // Not kept: after a sign-out this is where the previous member was.
    if (member === null && !isPublicRoute(pathname, segments)) router.replace('/');
    // `params` is read when the route changes: its own identity changes on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, segments, member, router]);
  return null;
};
