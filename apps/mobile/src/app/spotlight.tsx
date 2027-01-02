import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { SPOTLIGHT_KEY, spotlightCalls, turnState, type SpotlightView } from '@/lib/spotlight';
import { useFlag } from '@/stores/flags';
import { UpsellButton } from '@/components/upsell/upsell-button';

/**
 * MF6 Spotlight (MOD-07-MOB-09, P-0910), from ES2 while `spotlight.enabled` is on. Live now, with
 * the turn's views, likes and somewhats; the next turn scheduled (no time: the owner has not set
 * when turns run, GAP-MOD07-05, GAP-MOD07-29); or none planned yet. Free and Black Badge see that
 * Spotlight comes with Premium and Gold: the refusal's upsell opens D15 (P-1436); B0's has none yet.
 * "Don't put me in Spotlight" saves at once (`PUT /v1/me/spotlight`) and goes back on a failure.
 */
export default function Spotlight() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const enabled = useFlag('spotlight.enabled');
  const view = useQuery({ queryKey: SPOTLIGHT_KEY, queryFn: spotlightCalls.view, enabled });
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const setOptOut = async (optOut: boolean) => {
    if (saving) return;
    setSaving(true);
    setFailure(null);
    const before = queryClient.getQueryData<SpotlightView>(SPOTLIGHT_KEY);
    if (before) queryClient.setQueryData(SPOTLIGHT_KEY, { ...before, opt_out: optOut });
    try {
      const saved = await spotlightCalls.setOptOut(optOut);
      queryClient.setQueryData<SpotlightView>(SPOTLIGHT_KEY, (data) =>
        data ? { ...data, opt_out: saved } : data,
      );
    } catch (thrown) {
      if (before) queryClient.setQueryData(SPOTLIGHT_KEY, before);
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setSaving(false);
    }
  };

  const body = () => {
    if (!enabled) {
      return (
        <Text muted testID="mf6.off">
          {t('spotlight.unavailable')}
        </Text>
      );
    }
    if (view.isPending) return <Skeleton className="h-24 w-full rounded" />;
    if (view.error) {
      const refusal = toAppError(view.error);
      const reason = refusal.reason;
      if (reason === 'entitlement') {
        return (
          <View className="gap-3">
            <Text testID="mf6.upsell">{t('spotlight.paidOnly')}</Text>
            {/* P-1436: the refusal's upsell (Premium for a verified Free member; B0 none yet). */}
            <UpsellButton upsell={refusal.upsell} testID="mf6.upsell.button" />
          </View>
        );
      }
      return (
        <View className="gap-2">
          <ErrorText testID="mf6.error">
            {reason === 'feature_disabled'
              ? t('spotlight.unavailable')
              : errorText(t, toAppError(view.error))}
          </ErrorText>
          {reason === 'feature_disabled' ? null : (
            <Button
              label={t('common.retry')}
              variant="secondary"
              testID="mf6.retry"
              onPress={() => void view.refetch()}
            />
          )}
        </View>
      );
    }
    const data = view.data;
    const state = turnState(data.turn);
    return (
      <View className="gap-4">
        {state === 'live' && data.turn ? (
          <View className="gap-2" testID="mf6.live" accessibilityLiveRegion="polite">
            <Text variant="h2" accessibilityRole="header">
              {t('spotlight.live')}
            </Text>
            <Text testID="mf6.stats">
              {fillMessage(t('spotlight.stats'), {
                views: data.turn.impressions,
                likes: data.turn.likes_received,
                somewhats: data.turn.somewhats_received,
              })}
            </Text>
          </View>
        ) : state === 'scheduled' ? (
          <Text variant="h2" accessibilityRole="header" testID="mf6.scheduled">
            {t('spotlight.scheduled')}
          </Text>
        ) : (
          <Text variant="h2" accessibilityRole="header" testID="mf6.none">
            {t('spotlight.none')}
          </Text>
        )}
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: data.opt_out, disabled: saving || !online }}
          disabled={saving || !online}
          className="min-h-12 flex-row items-center gap-3"
          onPress={() => void setOptOut(!data.opt_out)}
          testID="mf6.optOut"
        >
          <Text>{data.opt_out ? '☑' : '☐'}</Text>
          <Text className="flex-1">{t('spotlight.optOut')}</Text>
        </Pressable>
        {failure ? <ErrorText testID="mf6.failure">{failure}</ErrorText> : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.MF6">
      <View className="px-4">
        <AuthHeader title={t('spotlight.title')} onBack={() => router.back()} />
      </View>
      <View className="gap-4 px-4">{body()}</View>
    </SafeAreaView>
  );
}
