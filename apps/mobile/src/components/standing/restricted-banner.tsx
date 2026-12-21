import { Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect } from 'react';
import { Pressable } from 'react-native';
import { useTranslate } from '@/lib/i18n';
import { as1Seen, markAs1Seen, STANDING_KEY, standingCalls } from '@/lib/standing';
import { useSessionStore } from '@/stores/session';

/**
 * The home banner of a restricted member (MOD-05-MOB-01, P-0715; plan §7): it leads to AS1, and
 * AS1 opens on its own once for each new restriction (the first time the app sees it).
 */
export const RestrictedBanner = () => {
  const t = useTranslate();
  const router = useRouter();
  const restricted = useSessionStore((state) => state.member?.status === 'restricted');
  const standing = useQuery({
    queryKey: STANDING_KEY,
    queryFn: standingCalls.read,
    enabled: restricted,
  });
  const restrictionId =
    standing.data?.restriction?.kind === 'restricted' ? standing.data.restriction.id : null;

  useEffect(() => {
    if (!restrictionId || as1Seen(restrictionId)) return;
    markAs1Seen(restrictionId);
    router.push('/account/restricted');
  }, [restrictionId, router]);

  if (!restricted) return null;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push('/account/restricted')}
      className="bg-surface px-4 py-3"
      testID="as1.banner"
    >
      <Text variant="body-sm">{t('as1.banner')}</Text>
    </Pressable>
  );
};
