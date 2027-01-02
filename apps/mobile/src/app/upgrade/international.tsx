import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText, useAnnounce } from '@/components/feedback';
import { useConfigSection } from '@/lib/config';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, firstFieldErrorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import {
  INTERNATIONAL_KEY,
  internationalCap,
  internationalRows,
  upgradeCalls,
  upgradeKey,
} from '@/lib/upgrade';
import { FlowError } from '@/components/upgrade/flow-error';
import { useUpgradeFlow } from '@/lib/upgrade-flow';

/**
 * GD2 "Where should we look?" (MOD-10-MOB-02, P-0917; rule 21), from D17's "International
 * countries" row. It lists the countries that take international members (P-0916's config
 * fields); one that is not a launch market yet reads "Opening soon" and cannot be chosen
 * (coordinator, 23 Dec 2026). The member's saved countries are read first
 * (`GET /v1/me/international`, P-0922; GAP-MOD10-112), since saving replaces the whole list: with
 * no read there is nothing to save over. At most Gold's `discovery.international_countries`, and
 * never above 5. Save sends `PUT /v1/me/international` in the order shown, which also records the
 * Gold flow's international step. Online only.
 */
export default function International() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const rows = internationalRows(useConfigSection('countries'), me.data?.country);
  const saved = useQuery({ queryKey: INTERNATIONAL_KEY, queryFn: upgradeCalls.international });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const cap = internationalCap(
    entitlements.data?.entitlements['discovery.international_countries'],
    entitlements.data?.plan,
  );
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useAnnounce(note);

  // Until the member changes it, the selection is what the server holds.
  const chosen: ReadonlySet<string> = picked ?? new Set(saved.data?.countries ?? []);
  // A saved country that cannot be chosen now (opening soon, or no longer international) is not
  // shown as chosen, does not count against the limit and is left out of the next save.
  const count = rows.filter((row) => row.selectable && chosen.has(row.iso2)).length;
  const full = count >= cap;
  const nameOf = (row: { iso2: string; nameKey: string }) =>
    (t(row.nameKey as MessageKey) as string | undefined) ?? row.iso2;

  const toggle = (iso2: string) => {
    setNote(null);
    const next = new Set(chosen);
    if (next.has(iso2)) next.delete(iso2);
    else if (!full) next.add(iso2);
    setPicked(next);
  };

  // P-1435: in the Gold flow, Save goes on to the next step not done (GD3, GD4, then pay).
  const flow = useUpgradeFlow('international');
  const save = async () => {
    if (busy || !online || !saved.data) return;
    if (picked === null) {
      if (flow.inFlow) await flow.goOn();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // In the order shown; only countries that can be chosen now.
      const countries = rows
        .filter((row) => row.selectable && chosen.has(row.iso2))
        .map((row) => row.iso2);
      queryClient.setQueryData(INTERNATIONAL_KEY, await upgradeCalls.saveInternational(countries));
      setPicked(null);
      setNote(t('upgrade.gd2.saved'));
      void queryClient.invalidateQueries({ queryKey: upgradeKey('gold') });
      void queryClient.invalidateQueries({ queryKey: ['discovery'] });
      if (flow.inFlow) await flow.goOn();
    } catch (thrown) {
      // A 422 on the countries says what is wrong with them (P-1012, X2).
      const error = toAppError(thrown);
      setError(firstFieldErrorText(t, error, t('upgrade.gd2.title')) ?? errorText(t, error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.GD2">
      <ScrollView contentContainerClassName="grow gap-4 px-4 pb-8">
        <AuthHeader onBack={() => router.back()} title={t('upgrade.gd2.title')} />
        {saved.error || me.error ? (
          <View className="gap-3">
            <ErrorText testID="gd2.loadError">
              {errorText(t, toAppError(saved.error ?? me.error))}
            </ErrorText>
            <Button
              label={t('common.retry')}
              variant="secondary"
              onPress={() => {
                if (saved.error) void saved.refetch();
                if (me.error) void me.refetch();
              }}
              testID="gd2.retry"
            />
          </View>
        ) : !saved.data || !me.data ? (
          // The list waits for the member too: their own country is never offered (P-0941).
          <View testID="gd2.loading">
            <Skeleton className="h-20 w-full rounded" />
          </View>
        ) : rows.length === 0 ? (
          // Nowhere else is open (at launch only the member's own country): nothing to choose or
          // save (coordinator, 24 Dec 2026).
          <View className="gap-3">
            <Text testID="gd2.none">{t('upgrade.gd2.none')}</Text>
            {/* P-1435: in the Gold flow there is nothing to choose here, but the flow goes on. */}
            {flow.inFlow ? (
              <>
                <FlowError failed={flow.failed} retry={flow.retry} />
                <Button
                  label={t('upgrade.step.continue')}
                  testID="gd2.continue"
                  disabled={!online}
                  onPress={() => void flow.goOn()}
                />
              </>
            ) : null}
          </View>
        ) : (
          <>
            <Text muted testID="gd2.limit">
              {fillMessage(t('upgrade.gd2.limit'), { max: cap })}
            </Text>
            <View className="gap-2">
              {rows.map((row) => {
                const on = row.selectable && chosen.has(row.iso2);
                const disabled = !row.selectable || (!on && full);
                return (
                  <Pressable
                    key={row.iso2}
                    accessibilityRole="checkbox"
                    accessibilityLabel={nameOf(row)}
                    accessibilityState={{ checked: on, disabled }}
                    accessibilityHint={row.selectable ? undefined : t('upgrade.gd2.openingSoon')}
                    disabled={disabled}
                    onPress={() => toggle(row.iso2)}
                    className={`min-h-11 flex-row items-center gap-3 rounded border border-border-strong px-3 ${disabled ? 'opacity-50' : ''}`}
                    testID={`gd2.country.${row.iso2}`}
                  >
                    <Text>{on ? '☑' : '☐'}</Text>
                    <Text className="flex-1">{nameOf(row)}</Text>
                    {row.selectable ? null : (
                      <Text variant="caption" muted testID={`gd2.soon.${row.iso2}`}>
                        {t('upgrade.gd2.openingSoon')}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
            {note ? <Text testID="gd2.saved">{note}</Text> : null}
            {error ? <ErrorText testID="gd2.error">{error}</ErrorText> : null}
            <FlowError failed={flow.failed} retry={flow.retry} />
            <Button
              label={t(flow.inFlow ? 'upgrade.step.continue' : 'upgrade.gd2.save')}
              testID="gd2.save"
              disabled={busy || !online || (picked === null && !flow.inFlow)}
              onPress={() => void save()}
            />
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
