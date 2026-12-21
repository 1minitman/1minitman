import { usePathname, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { useSessionStore } from '@/stores/session';

/** Where a suspended or banned member may be: A0 (which routes them) and H6. */
const ALLOWED = new Set(['/', '/suspended']);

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
  const away = blocked && !ALLOWED.has(pathname);
  useEffect(() => {
    if (away) router.replace('/suspended');
  }, [away, router]);
  return null;
};
