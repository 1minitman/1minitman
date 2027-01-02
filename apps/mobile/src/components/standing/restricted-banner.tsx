import { Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect } from 'react';
import { Pressable } from 'react-native';
import { useTranslate } from '@/lib/i18n';
import { as1Seen, markAs1Seen, openWarnings, STANDING_KEY, standingCalls } from '@/lib/standing';
import { useSessionStore } from '@/stores/session';

/**
 * The home banner of a restricted member (MOD-05-MOB-01, P-0715; plan §7): it leads to AS1, and
 * AS1 opens on its own once for each new restriction (the first time the app sees it). P-1437
 * (GAP-MOD09-03): an active member with a warning they can still appeal gets the banner too, and
 * AS1 opens once for each new warning, so a member learns of the decision and of their appeal
 * before its window closes (coordinator, 2 Jan 2027). P-1438: an open age check with no ID sent
 * leads to its screen, which opens on its own once per request.
 */
export const RestrictedBanner = () => {
  const t = useTranslate();
  const router = useRouter();
  const status = useSessionStore((state) => state.member?.status);
  const restricted = status === 'restricted';
  const standing = useQuery({
    queryKey: STANDING_KEY,
    queryFn: standingCalls.read,
    enabled: restricted || status === 'active',
  });
  const restrictionId =
    standing.data?.restriction?.kind === 'restricted' ? standing.data.restriction.id : null;
  const open = openWarnings(standing.data);
  // The newest warning not yet shown (warnings come newest first).
  const unseenWarning = open.find((warning) => !as1Seen(warning.id))?.id ?? null;
  // P-1438: an open age check with no ID sent yet (rule 19 has a deadline). It carries no id of its
  // own, so its due date names it for the once-only opening.
  const check = standing.data?.age_check ?? null;
  const ageOpen = check?.status === 'open' && !check.submitted_at;
  const ageKey = ageOpen ? `age:${check.due_at ?? 'open'}` : null;

  useEffect(() => {
    if (restrictionId && !as1Seen(restrictionId)) {
      markAs1Seen(restrictionId);
      router.push('/account/restricted');
    } else if (ageKey && !as1Seen(ageKey)) {
      markAs1Seen(ageKey);
      router.push('/account/age-check');
    } else if (unseenWarning) {
      markAs1Seen(unseenWarning);
      router.push('/account/restricted');
    }
  }, [restrictionId, ageKey, unseenWarning, router]);

  if (!restricted && !ageOpen && open.length === 0) return null;
  // A restriction first, then the age check, then a warning.
  const [target, key] = restricted
    ? (['/account/restricted', 'as1.banner'] as const)
    : ageOpen
      ? (['/account/age-check', 'ageCheck.banner'] as const)
      : (['/account/restricted', 'as1.warning.banner'] as const);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push(target)}
      className="bg-surface px-4 py-3"
      testID="as1.banner"
    >
      <Text variant="body-sm">{t(key)}</Text>
    </Pressable>
  );
};
