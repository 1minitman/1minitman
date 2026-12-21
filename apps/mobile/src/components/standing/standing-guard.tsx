import { usePathname, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { useSessionStore } from '@/stores/session';

/**
 * Where a suspended or banned member may be: A0 (which routes them), H6, and help (H1, H1A): they
 * read it with no guard and may vote on it (GAP-MOD14-64, P-0784, P-0785).
 */
const ALLOWED = new Set(['/', '/suspended', '/help']);
const allowed = (pathname: string) => ALLOWED.has(pathname) || pathname.startsWith('/help/');

/**
 * Keeps a suspended or banned member on H6 wherever they are, a deep link included (P-0715):
 * any other route is replaced with H6. The limited session would refuse those screens' calls
 * anyway (TRX-005); this spares the member a broken screen.
 */
export const StandingGuard = () => {
  const blocked = useSessionStore(
    (state) => state.member?.status === 'suspended' || state.member?.status === 'banned',
  );
  const pathname = usePathname();
  const router = useRouter();
  const away = blocked && !allowed(pathname);
  useEffect(() => {
    if (away) router.replace('/suspended');
  }, [away, router]);
  return null;
};
