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
 * before its window closes (coordinator, 2 Jan 2027).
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

  useEffect(() => {
    const id = restrictionId && !as1Seen(restrictionId) ? restrictionId : unseenWarning;
    if (!id) return;
    markAs1Seen(id);
    router.push('/account/restricted');
  }, [restrictionId, unseenWarning, router]);

  if (!restricted && open.length === 0) return null;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push('/account/restricted')}
      className="bg-surface px-4 py-3"
      testID="as1.banner"
    >
      <Text variant="body-sm">{t(restricted ? 'as1.banner' : 'as1.warning.banner')}</Text>
    </Pressable>
  );
};
