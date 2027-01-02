import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { UPGRADE_PLANS, type UpgradePlan } from '@1minitman/contracts';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText, useAnnounce } from '@/components/feedback';
import { chatsCalls } from '@/lib/chats';
import { useConfigSection } from '@/lib/config';
import { react } from '@/lib/discovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { perWeek } from '@/lib/requests';
import { internationalOpen, replayOf, upgradeCalls, upgradeKey } from '@/lib/upgrade';

const planOf = (value: unknown): UpgradePlan =>
  (UPGRADE_PLANS as readonly unknown[]).includes(value) ? (value as UpgradePlan) : 'premium';

/**
 * P6 and GD6 "your plan is active" (MOD-10-MOB-02, P-0915), opened when the plan rises to Premium
 * or Gold. `GET /v1/upgrade?plan=` delivers the pending action once (the read completes it), so
 * it is read once here and never again. The action the member chose before paying is performed:
 * a chat or "keep talking" (P6) is opened from D8's list, a profile (D4), a Direct Spec, a like
 * or somewhat sent again through the reaction call (refused, it is dropped with a neutral line
 * that never says why), and "go international" is GD6. With none, the plain "your plan is
 * active". P6 shows no conversation count (no source gives one; coordinator, 23 Dec 2026).
 */
export default function PlanActive() {
  const t = useTranslate();
  const router = useRouter();
  const success = useHaptic('success');
  const plan = planOf(useLocalSearchParams<{ plan?: string }>().plan);
  const view = useQuery({
    // Its own entry: an earlier "not held yet" (D17's read) must not stand in for this one.
    queryKey: [...upgradeKey(plan), 'active'],
    queryFn: () => upgradeCalls.view(plan),
    // The read completes the action: once is all.
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const countries = useConfigSection('countries');
  const replay = view.data?.held ? replayOf(view.data.pending_action) : null;
  const chats = useQuery({
    queryKey: ['upgrade', 'chat', replay?.kind === 'chat' ? replay.userId : null],
    queryFn: () => chatsCalls.conversations(),
    enabled: replay?.kind === 'chat',
  });
  const [reactionGone, setReactionGone] = useState(false);
  const sent = useRef(false);
  const played = useRef(false);

  useEffect(() => {
    if (!view.data?.held || played.current) return;
    played.current = true;
    success();
  }, [view.data, success]);

  useEffect(() => {
    if (replay?.kind !== 'react' || sent.current) return;
    sent.current = true;
    react({ user_id: replay.userId }, replay.reaction, 'for_you').catch(() =>
      setReactionGone(true),
    );
  }, [replay]);

  const title = t(plan === 'gold' ? 'upgrade.active.gold' : 'upgrade.active.premium');
  useAnnounce(view.data?.held ? title : null);
  const done = () => router.replace('/(tabs)/specs');
  const go = (href: string) => () => router.replace(href as Href);

  const body = () => {
    if (view.isPending) return <Skeleton className="h-32 w-full rounded" />;
    if (view.error) {
      // P-1013 (TRX-789) M20: a refused read delivered nothing, so reading again on request is safe.
      return (
        <View className="gap-3">
          <ErrorText testID="upgrade.active.error">
            {errorText(t, toAppError(view.error))}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="upgrade.active.retry"
            onPress={() => void view.refetch()}
          />
        </View>
      );
    }
    if (!view.data.held) {
      return (
        <Text muted testID="upgrade.active.notYet">
          {t('upgrade.active.notYet')}
        </Text>
      );
    }
    if (replay?.kind === 'chat') {
      const row = chats.data?.items.find((item) => item.other_user_id === replay.userId);
      const max = entitlements.data?.entitlements['chat.open_conversations'];
      return (
        <View className="gap-3" testID="p6.chat">
          <Text testID="p6.chatOpen">
            {row?.other_nickname
              ? fillMessage(t('upgrade.p6.chatWith'), { name: row.other_nickname })
              : t('upgrade.p6.chatOpen')}
          </Text>
          {typeof max === 'number' ? (
            <Text variant="body-sm" muted testID="p6.upTo">
              {fillMessage(t('upgrade.p6.upTo'), { max })}
            </Text>
          ) : null}
          <Button
            label={t('upgrade.continue')}
            testID="p6.continue"
            disabled={chats.isPending}
            onPress={go(row ? `/chat/${row.conversation_id}` : '/(tabs)/chats')}
          />
        </View>
      );
    }
    if (replay?.kind === 'profile' || replay?.kind === 'directSpec') {
      return (
        <Button
          label={t('upgrade.continue')}
          testID="upgrade.active.continue"
          onPress={go(
            replay.kind === 'profile' ? `/spec/${replay.userId}` : `/direct-spec/${replay.userId}`,
          )}
        />
      );
    }
    if (replay?.kind === 'react') {
      return (
        <View className="gap-3">
          <Text muted testID="upgrade.active.reaction">
            {t(reactionGone ? 'upgrade.active.reactionGone' : `upgrade.active.${replay.reaction}`)}
          </Text>
          <Button label={t('upgrade.continue')} testID="upgrade.active.continue" onPress={done} />
        </View>
      );
    }
    if (plan === 'gold') {
      const week = perWeek(entitlements.data?.entitlements);
      return (
        <View className="gap-3" testID="gd6">
          {internationalOpen(countries) ? (
            <Button
              label={t('upgrade.gd6.explore')}
              testID="gd6.explore"
              onPress={go('/(tabs)/specs?tab=international')}
            />
          ) : (
            <Text variant="body-sm" muted testID="gd6.openingSoon">
              {t('upgrade.gd6.openingSoon')}
            </Text>
          )}
          {week !== null ? (
            <Text variant="body-sm" muted testID="gd6.directSpecs">
              {fillMessage(t('upgrade.gd6.directSpecs'), { count: week })}
            </Text>
          ) : null}
          <Button
            label={t('upgrade.continue')}
            variant="secondary"
            testID="upgrade.active.continue"
            onPress={done}
          />
        </View>
      );
    }
    return <Button label={t('upgrade.continue')} testID="upgrade.active.continue" onPress={done} />;
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID={plan === 'gold' ? 'screen.GD6' : 'screen.P6'}>
      <ScrollView contentContainerClassName="grow gap-4 px-4 pb-8">
        {/* P-1457: the plan comes from the route, so it is named only once the server says it is
            held; a link to this screen never shows "your Gold plan is active" by itself. */}
        <AuthHeader onBack={done} title={view.data?.held ? title : undefined} />
        {body()}
      </ScrollView>
    </SafeAreaView>
  );
}
