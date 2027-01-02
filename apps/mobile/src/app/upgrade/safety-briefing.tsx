import { Button, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText, useAnnounce } from '@/components/feedback';
import { toAppError } from '@/lib/errors';
import { fillMessage, dateLocale } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import {
  allCardsViewed,
  BRIEFING_CARDS,
  upgradeCalls,
  upgradeKey,
  type SafetyBriefingAck,
} from '@/lib/upgrade';
import { usePreferencesStore } from '@/stores/preferences';
import { FlowError } from '@/components/upgrade/flow-error';
import { useUpgradeFlow } from '@/lib/upgrade-flow';

const dateOf = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(dateLocale(locale), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(iso));

/**
 * GD3 the cross-border safety briefing (MOD-10-MOB-02, P-0915; rule 21), from D17's "Safety
 * briefing" row. Four cards, one at a time; a card counts as viewed once shown. The confirm tick
 * unlocks only after all four, and Confirm sends `POST /v1/me/safety-briefing/ack` with the cards
 * and the app's briefing version (GAP-MOD10-45). The stored tick says until when it holds
 * (`gold.briefing_refresh_months`). Online only. Card copy is the app's (GAP-MOD10-107).
 */
export default function SafetyBriefing() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline() !== false;
  const [index, setIndex] = useState(0);
  // The first card is shown at once; each other one counts once it is navigated to.
  const [viewed, setViewed] = useState<ReadonlySet<number>>(new Set([BRIEFING_CARDS[0]]));
  const [ticked, setTicked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stored, setStored] = useState<SafetyBriefingAck | null>(null);
  // P-1435: in the Gold flow, Continue after the acknowledgement goes on to the next step not done.
  const flow = useUpgradeFlow('safety_briefing');
  const card = BRIEFING_CARDS[index] ?? BRIEFING_CARDS[0];
  const ready = allCardsViewed(viewed);

  const show = (to: number) => {
    const at = Math.min(BRIEFING_CARDS.length - 1, Math.max(0, to));
    setIndex(at);
    const next = BRIEFING_CARDS[at] ?? BRIEFING_CARDS[0];
    setViewed((before) => (before.has(next) ? before : new Set([...before, next])));
  };

  const done = stored
    ? fillMessage(t('upgrade.gd3.done'), { date: dateOf(stored.expires_at, locale) })
    : null;
  useAnnounce(done);

  const confirm = async () => {
    if (!ready || !ticked || busy || !online) return;
    setBusy(true);
    setError(null);
    try {
      setStored(await upgradeCalls.acknowledgeBriefing([...viewed].sort((a, b) => a - b)));
      void queryClient.invalidateQueries({ queryKey: upgradeKey('gold') });
    } catch (thrown) {
      setError(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.GD3">
      <ScrollView contentContainerClassName="grow gap-4 px-4 pb-8">
        <AuthHeader onBack={() => router.back()} title={t('upgrade.gd3.title')} />
        {stored ? (
          <View className="gap-3">
            <Text testID="gd3.done">{done}</Text>
            <Button
              label={t('upgrade.continue')}
              testID="gd3.close"
              onPress={() => void flow.goOn()}
            />
          </View>
        ) : (
          <>
            <View className="gap-2 rounded border border-border p-4" testID={`gd3.card.${card}`}>
              <Text variant="caption" muted>
                {fillMessage(t('upgrade.gd3.step'), { n: card, total: BRIEFING_CARDS.length })}
              </Text>
              <Text className="font-title">{t(`upgrade.gd3.card${card}.title`)}</Text>
              <Text>{t(`upgrade.gd3.card${card}.body`)}</Text>
            </View>
            <View className="flex-row gap-3">
              <View className="flex-1">
                <Button
                  label={t('upgrade.gd3.back')}
                  variant="secondary"
                  testID="gd3.back"
                  disabled={index === 0}
                  onPress={() => show(index - 1)}
                />
              </View>
              <View className="flex-1">
                <Button
                  label={t('upgrade.gd3.next')}
                  variant="secondary"
                  testID="gd3.next"
                  disabled={index === BRIEFING_CARDS.length - 1}
                  onPress={() => show(index + 1)}
                />
              </View>
            </View>
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: ticked, disabled: !ready }}
              accessibilityHint={ready ? undefined : t('upgrade.gd3.locked')}
              disabled={!ready}
              onPress={() => setTicked((on) => !on)}
              className={`min-h-11 flex-row items-center gap-3 rounded border border-border-strong px-3 ${ready ? '' : 'opacity-50'}`}
              testID="gd3.tick"
            >
              <Text>{ticked ? '☑' : '☐'}</Text>
              <Text className="flex-1">{t('upgrade.gd3.tick')}</Text>
            </Pressable>
            {ready ? null : (
              <Text variant="body-sm" muted testID="gd3.locked">
                {t('upgrade.gd3.locked')}
              </Text>
            )}
            {error ? <ErrorText testID="gd3.error">{error}</ErrorText> : null}
            <FlowError failed={flow.failed} retry={flow.retry} />
            <Button
              label={t('upgrade.gd3.confirm')}
              testID="gd3.confirm"
              disabled={!ready || !ticked || busy || !online}
              onPress={() => void confirm()}
            />
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
