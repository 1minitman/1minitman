import { useEffect } from 'react';
import { storeSignIn, storeSignOut } from '@/lib/store';
import { reportError } from '@/lib/sentry';
import { useSessionStore } from '@/stores/session';

/**
 * P-1341 (TRX-1116): the store SDK follows who is signed in. RevenueCat's buyer is the member's
 * id (TRX-296), set as a member signs in and let go as they sign out, so a purchase is never made
 * or restored in someone else's name. Nothing happens in a build with no store purchase.
 */
export const StoreIdentity = () => {
  const memberId = useSessionStore((state) => state.member?.id ?? null);
  useEffect(() => {
    const change = memberId ? storeSignIn(memberId) : storeSignOut();
    change.catch(reportError);
  }, [memberId]);
  return null;
};
