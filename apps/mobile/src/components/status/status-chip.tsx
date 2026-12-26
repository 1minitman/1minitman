import { Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { Pressable } from 'react-native';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';

/** D1's status chip (P-0716): the member's presence from `GET /v1/me`; it opens D2. */
export const StatusChip = () => {
  const t = useTranslate();
  const router = useRouter();
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  if (!me.data) return null;
  const label = t(`status.presence.${me.data.presence_pref}`);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={fillMessage(t('status.open'), { status: label })}
      onPress={() => router.push('/status')}
      className="ml-auto mr-1 h-11 justify-center rounded px-2"
      testID="status.chip"
    >
      <Text variant="body-sm">{label}</Text>
    </Pressable>
  );
};
