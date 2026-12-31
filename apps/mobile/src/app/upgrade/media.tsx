import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { Linking, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { FlowError } from '@/components/upgrade/flow-error';
import { SlotGrid } from '@/components/profile/slot-grid';
import { UploadStatus } from '@/components/profile/upload-status';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { slotsOf, type SlotKind } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import { flowOf, useUpgradeFlow } from '@/lib/upgrade-flow';
import { useMediaUpload } from '@/lib/use-media-upload';
import { useCaptureProtection } from '@/lib/capture-protection';

/** No limit (null) shows the slots taken and one more to add. */
const capOf = (limit: number | null | undefined, taken: number) =>
  limit === null || limit === undefined ? taken + 1 : limit;

/**
 * P4 Photos and clips (Premium) and GD4 (Gold) (MOD-04-MOB-04, P-0924; [INV P4, GD4]),
 * `/upgrade/media?plan=premium|gold`. The slots go up to the plan being bought: its
 * `media.photos_max` and `media.clips_max` from `GET /v1/upgrade`'s `media_limits` (P-0926,
 * GAP-MOD10-113), "Photos 4 of 20". Each upload names that plan (`upgrade_plan`, P-0886): what lands
 * above the member's current cap waits hidden and is badged "Visible once you upgrade" until the
 * plan is held. One completed photo or clip records the media step of both flows (P-0877).
 * Continue goes to the next step, which is payment: the billing web app (https only; hidden while
 * `billing.web_app_url` is unset, coordinator, 23 Dec 2026). "Skip for now" moves on with nothing
 * written, so the step stays open (no skipped state, P-0877). Reordering and PM2's sheet stay
 * on PM1.
 */
export default function UpgradeMedia() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const plan = flowOf(useLocalSearchParams<{ plan?: string }>().plan) ?? 'premium';
  const flow = useUpgradeFlow('media');
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const adding = useMediaUpload(() => void queryClient.invalidateQueries({ queryKey: ME_KEY }));
  const screen = plan === 'gold' ? 'GD4' : 'P4';

  const media = me.data?.media ?? [];
  const photos = slotsOf(media, 'photo');
  const clips = slotsOf(media, 'clip');
  const limits = flow.limits;
  const counted = (kind: SlotKind, taken: number) => {
    const max = kind === 'photo' ? limits?.photos : limits?.clips;
    return typeof max === 'number'
      ? fillMessage(t(`upgrade.media.${kind}.of`), { count: taken, max })
      : fillMessage(t(`upgrade.media.${kind}.count`), { count: taken });
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID={`screen.${screen}`}>
      <ScrollView contentContainerClassName="grow gap-4 px-4 pb-8">
        <AuthHeader onBack={() => router.back()} title={t(`upgrade.media.title.${plan}`)} />
        {me.error ? (
          <ErrorText testID="media.loadError">{errorText(t, toAppError(me.error))}</ErrorText>
        ) : !me.data ? (
          <View testID="media.loading">
            <Skeleton className="h-36 w-full rounded" />
          </View>
        ) : (
          <>
            <Text muted>{t('upgrade.media.lead')}</Text>
            {adding.state ? (
              <UploadStatus
                state={adding.state}
                onDismiss={adding.dismiss}
                onCancel={adding.cancel}
              />
            ) : null}
            <View className="gap-2">
              <Text variant="label" muted testID="media.photos.count">
                {counted('photo', photos.length)}
              </Text>
              <SlotGrid
                kind="photo"
                slots={photos}
                cap={capOf(limits?.photos, photos.length)}
                disabled={!online || adding.busy}
                onMove={() => undefined}
                onOpen={() => undefined}
                onAdd={() => void adding.start('photo', plan)}
              />
            </View>
            <View className="gap-2">
              <Text variant="label" muted testID="media.clips.count">
                {counted('clip', clips.length)}
              </Text>
              <SlotGrid
                kind="clip"
                slots={clips}
                cap={capOf(limits?.clips, clips.length)}
                disabled={!online || adding.busy}
                onMove={() => undefined}
                onOpen={() => undefined}
                onAdd={() => void adding.start('clip', plan)}
              />
            </View>
            <FlowError failed={flow.failed} retry={flow.retry} />
            {flow.payUnavailable ? (
              <Text muted testID="media.payUnavailable">
                {t('billing.purchase.unavailable')}
              </Text>
            ) : null}
            {flow.inAppPay ? (
              <Button
                label={t('upgrade.media.pay')}
                testID="media.pay"
                onPress={() => router.push(flow.inAppPay as Href)}
              />
            ) : flow.pay ? (
              <Button
                label={t('upgrade.media.pay')}
                testID="media.pay"
                onPress={() => void Linking.openURL(flow.pay!).catch(() => undefined)}
              />
            ) : (
              <Button
                label={t('upgrade.step.continue')}
                testID="media.continue"
                disabled={adding.busy}
                onPress={() => void flow.goOn()}
              />
            )}
            <Button
              label={t('upgrade.media.skip')}
              variant="secondary"
              testID="media.skip"
              onPress={() => void flow.goOn()}
            />
            {online ? null : (
              <Text variant="body-sm" muted testID="media.offline">
                {t('pm1.offline')}
              </Text>
            )}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
