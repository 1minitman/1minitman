import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { CONVERSATIONS_KEY, chatsCalls } from '@/lib/chats';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { useFlag } from '@/stores/flags';

/** The entitlement that allows audio and video calls (Gold). */
const CALLS_ENTITLEMENT = 'calls.audio_video';

/**
 * MF4 Calls (MOD-08-MOB-07, P-0816), by conversation. At launch it has two states only (plan §7):
 * "Coming soon" while `calls.enabled` is off, and "Calls come with Gold" without
 * `calls.audio_video`, with no upgrade button (D15 is not built, GAP-MOD07-37). With the flag on
 * and Gold it still says "Coming soon": Calling, Incoming and In video call are MOD-08-MOB-D1,
 * after launch (OD-20). No call endpoint is reached from here, and nothing plays (the call sound and
 * the haptic come with calling). D9's call button shows only while the flag is on; a deep link
 * here with it off says "Coming soon" too.
 */
export default function CallScreen() {
  const t = useTranslate();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const callsOn = useFlag('calls.enabled');
  const entitlements = useQuery({
    queryKey: ENTITLEMENTS_KEY,
    queryFn: profileCalls.entitlements,
    enabled: callsOn,
  });
  const chats = useQuery({
    queryKey: CONVERSATIONS_KEY,
    queryFn: () => chatsCalls.conversations(),
  });
  const name = chats.data?.items.find((row) => row.conversation_id === id)?.other_nickname ?? null;

  const body = () => {
    if (callsOn && entitlements.isPending) {
      return (
        <View testID="mf4.loading">
          <Skeleton className="h-16 w-full rounded" />
        </View>
      );
    }
    if (callsOn && !entitlements.data) {
      // P-1013 (TRX-789) M8: the entitlements read failed: the error with Retry, never "Calls come
      // with Gold" for a plan that is not known.
      return (
        <View className="gap-3">
          <ErrorText testID="mf4.error">
            {messageOr(t, messageKeyFor(toAppError(entitlements.error)), 'error.internal')}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="mf4.retry"
            onPress={() => void entitlements.refetch()}
          />
        </View>
      );
    }
    const gold = entitlements.data?.entitlements[CALLS_ENTITLEMENT] === true;
    if (callsOn && !gold) {
      return (
        <Text className="text-center" accessibilityLiveRegion="polite" testID="mf4.notGold">
          {t('mf4.notGold')}
        </Text>
      );
    }
    return (
      <View className="items-center gap-2" testID="mf4.soon">
        <Text variant="h3" accessibilityLiveRegion="polite">
          {t('mf4.soon')}
        </Text>
        <Text muted className="text-center">
          {name ? fillMessage(t('mf4.soonBodyName'), { name }) : t('mf4.soonBody')}
        </Text>
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.MF4">
      <Stack.Screen options={{ headerShown: false }} />
      <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
        <Button
          label={t('chat.back')}
          variant="ghost"
          testID="mf4.back"
          onPress={() => router.back()}
        />
        <Text variant="title" className="flex-1" accessibilityRole="header" numberOfLines={1}>
          {t('mf4.title')}
        </Text>
      </View>
      <View className="flex-1 justify-center gap-6 px-6">
        {body()}
        <Button
          label={t('mf4.backToChat')}
          variant="secondary"
          testID="mf4.backToChat"
          onPress={() => router.back()}
        />
      </View>
    </SafeAreaView>
  );
}
