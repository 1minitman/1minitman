import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback } from 'react';
import { wasBlockedHere } from './safety';

/**
 * A screen of another member (their chat, match, intro or Direct Spec) leaves once they are
 * blocked here (P-1044, TRX-820; MOD-09 rule 9): when H4 or H3 closes and the screen is in focus
 * again, it goes back instead of showing what is left of them. D4 does the same (P-0981).
 */
export const useLeaveIfBlocked = (userId: string | null | undefined) => {
  const router = useRouter();
  useFocusEffect(
    useCallback(() => {
      if (userId && wasBlockedHere(userId)) router.back();
    }, [userId, router]),
  );
};
