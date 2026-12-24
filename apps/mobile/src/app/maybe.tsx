import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { LIKES_SUMMARY_KEY, likesCalls } from '@/lib/likes';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';

/**
 * MF1 one-sided, "Someone is curious" (MOD-07-MOB-08, P-0884), opened from D7's blurred
 * "somewhat" likes. How many are a little curious, from `GET /v1/likes/summary` (no entitlement),
 * and "See in Likes" (D7); never who or a picture: the plan's `kinds=somewhat` read needs
 * `likes.sort_filter`, and rebuilding that filter on the client would go round it (coordinator,
 * 23 Dec 2026; GAP-MOD07-48). Without `likes.see_who` it says the Black Badge shows who, with no
 * button while B0's entry is not shown (GAP-MOD07-37).
 */
export default function SomeoneCurious() {
  const t = useTranslate();
  const router = useRouter();
  const summary = useQuery({ queryKey: LIKES_SUMMARY_KEY, queryFn: likesCalls.summary });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const count = summary.data?.counts.somewhat ?? 0;
  const seesWho = entitlements.data?.entitlements['likes.see_who'] === true;

  const body = () => {
    if (summary.isPending) return <Skeleton className="h-16 w-full rounded" />;
    if (summary.error) {
      return (
        <View className="gap-2">
          <ErrorText testID="maybe.error">
            {messageOr(t, messageKeyFor(toAppError(summary.error)), 'error.internal')}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="maybe.retry"
            onPress={() => void summary.refetch()}
          />
        </View>
      );
    }
    if (count === 0) {
      return (
        <Text muted testID="maybe.none">
          {t('maybe.none')}
        </Text>
      );
    }
    return (
      <View className="gap-3">
        <Text variant="h2" accessibilityRole="header" testID="maybe.count">
          {fillMessage(t(count === 1 ? 'maybe.curious.one' : 'maybe.curious.other'), { count })}
        </Text>
        {seesWho ? null : (
          <Text muted testID="maybe.seeWho">
            {t('maybe.seeWho')}
          </Text>
        )}
        <Button
          label={t('maybe.seeInLikes')}
          testID="maybe.seeInLikes"
          onPress={() => router.replace('/likes')}
        />
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.MF1.oneSided">
      <View className="px-4">
        <AuthHeader title={t('maybe.oneSidedTitle')} onBack={() => router.back()} />
      </View>
      <View className="gap-4 px-4">{body()}</View>
    </SafeAreaView>
  );
}
