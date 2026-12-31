import { Button, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { BILLING_KEY, billingCalls, type BillingCalls } from '@/lib/billing';
import { toAppError } from '@/lib/errors';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { restoreStorePurchases, storeAvailable } from '@/lib/store';

type Line = { kind: 'done' | 'error'; text: string } | null;

/**
 * BL1's "Restore purchases" (MOD-10-MOB-01, P-1341): the store's purchases on this device are sent
 * to RevenueCat, then the API has them re-read (at most once an hour; the plan follows on
 * `entitlements.changed`). Shown only where the store purchase exists in this build. Never queued
 * offline: the button waits for the connection (MOD-10 §7).
 */
export const RestorePurchases = ({
  calls = billingCalls,
}: {
  calls?: Pick<BillingCalls, 'restore'>;
}) => {
  const t = useTranslate();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<Line>(null);
  if (!storeAvailable()) return null;

  const restore = async () => {
    setBusy(true);
    setLine(null);
    try {
      const outcome = await restoreStorePurchases(calls);
      if (outcome.kind === 'store_failed') {
        setLine({ kind: 'error', text: t('billing.restore.storeFailed') });
        return;
      }
      queryClient.setQueryData(BILLING_KEY, outcome.billing);
      setLine({
        kind: 'done',
        text: t(
          outcome.kind === 'requested'
            ? 'billing.restore.requested'
            : 'billing.restore.alreadyRequested',
        ),
      });
    } catch (thrown) {
      setLine({ kind: 'error', text: errorText(t, toAppError(thrown)) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-2">
      <Button
        label={t('billing.restore')}
        variant="secondary"
        testID="bl1.restore"
        disabled={busy || !online}
        onPress={() => void restore()}
      />
      {line?.kind === 'done' ? (
        <Text variant="body-sm" muted accessibilityLiveRegion="polite" testID="bl1.restore.done">
          {line.text}
        </Text>
      ) : null}
      {line?.kind === 'error' ? (
        <ErrorText testID="bl1.restore.error">{line.text}</ErrorText>
      ) : null}
    </View>
  );
};
