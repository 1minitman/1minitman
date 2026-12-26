import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { FlatList, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import {
  BILLING_HISTORY_KEY,
  billingCalls,
  longDate,
  money,
  type BillingHistoryItem,
} from '@/lib/billing';
import { toAppError } from '@/lib/errors';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { usePreferencesStore } from '@/stores/preferences';
import { useCaptureProtection } from '@/lib/capture-protection';

/**
 * BL2 Billing history (MOD-10-MOB-03, P-0899): the member's own ledger, newest first, paged
 * (`GET /v1/me/billing/history`): what, when, how much (US dollars, rule 16) and how it went; a
 * row with a receipt opens its PDF through a short-lived link (`GET /v1/me/invoices/{id}/pdf`) in
 * the in-app browser. Never a provider reference or more of a card than brand and last four.
 */
export default function BillingHistory() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline() !== false;
  const history = useInfiniteQuery({
    queryKey: BILLING_HISTORY_KEY,
    queryFn: ({ pageParam }) => billingCalls.history(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor : null),
  });
  const [opening, setOpening] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const items = (history.data?.pages ?? []).flatMap((page) => page.items);

  const receipt = async (item: BillingHistoryItem) => {
    if (!item.invoice_id || opening) return;
    setOpening(item.id);
    setFailure(null);
    try {
      await WebBrowser.openBrowserAsync(await billingCalls.invoicePdf(item.invoice_id));
    } catch (thrown) {
      const error = toAppError(thrown);
      setFailure(
        error.reason === 'not_rendered' ? t('billing.history.notReady') : errorText(t, error),
      );
    } finally {
      setOpening(null);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.BL2">
      <View className="px-4">
        <AuthHeader title={t('billing.history.title')} onBack={() => router.back()} />
      </View>
      {failure ? (
        <View className="px-4">
          <ErrorText testID="bl2.failure">{failure}</ErrorText>
        </View>
      ) : null}
      {history.isPending ? (
        <View className="p-4">
          <Skeleton className="h-16 w-full rounded" />
        </View>
      ) : history.error && items.length === 0 ? (
        <View className="gap-2 p-4">
          <ErrorText testID="bl2.error">{errorText(t, toAppError(history.error))}</ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="bl2.retry"
            onPress={() => void history.refetch()}
          />
        </View>
      ) : (
        <FlatList
          contentContainerClassName="px-4 pb-10"
          data={items}
          keyExtractor={(item) => item.id}
          ListEmptyComponent={
            <Text muted className="py-6 text-center" testID="bl2.empty">
              {t('billing.history.empty')}
            </Text>
          }
          ListFooterComponent={
            history.hasNextPage ? (
              <Button
                label={t('chats.more')}
                variant="secondary"
                testID="bl2.more"
                disabled={history.isFetchingNextPage || !online}
                onPress={() => void history.fetchNextPage()}
              />
            ) : undefined
          }
          renderItem={({ item }) => {
            const what = t(`billing.kind.${item.kind}`);
            const amount = money(item.amount_usd_cents, locale);
            const status = t(`billing.status.${item.status}`);
            const card =
              item.card_brand && item.card_last4
                ? `${item.card_brand} •••• ${item.card_last4}`
                : null;
            return (
              <View
                className="gap-1 border-b border-border py-3"
                accessible
                accessibilityLabel={[what, longDate(item.occurred_at, locale), amount, status, card]
                  .filter(Boolean)
                  .join(', ')}
                testID={`bl2.row.${item.id}`}
              >
                <View className="flex-row justify-between">
                  <Text className="font-title">{what}</Text>
                  <Text>{amount}</Text>
                </View>
                <Text variant="body-sm" muted>
                  {[longDate(item.occurred_at, locale), status, card].filter(Boolean).join(' · ')}
                </Text>
                {item.invoice_id ? (
                  <Button
                    label={t('billing.history.receipt')}
                    variant="ghost"
                    testID={`bl2.receipt.${item.id}`}
                    disabled={opening !== null || !online}
                    onPress={() => void receipt(item)}
                  />
                ) : null}
              </View>
            );
          }}
        />
      )}
    </SafeAreaView>
  );
}
