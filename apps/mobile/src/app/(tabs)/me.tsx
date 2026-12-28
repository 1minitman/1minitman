import Feather from '@expo/vector-icons/Feather';
import type { ComponentRef } from 'react';
import { Button, Skeleton, Text, useThemeColor } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { Pressable, ScrollView, View, type Text as NativeText } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { mainPhoto, missingInPlanOrder, tierOf, type Tier } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, SETTINGS_KEY, settingsCalls } from '@/lib/settings';
import { RemoteImage } from '@/components/remote-image';
import { useFocusOnMount } from '@/lib/a11y-focus';
import { useLoadState } from '@/lib/load-state';

const AVATAR = 112;
const RING_COLOUR = {
  basic: 'tier-basic',
  blackBadge: 'tier-black-badge',
  premium: 'tier-premium',
  gold: 'tier-gold',
} as const satisfies Record<Tier, string>;

/**
 * D14 My profile (MOD-04-MOB-01, P-0663): the main photo in its tier ring, the nickname, the tier
 * name, and profile strength with what is missing, from `GET /v1/me`. The gear opens D17
 * Settings. Loading shows a skeleton, a failed read says so with a retry, and offline shows the
 * cached profile. Edit profile opens PM1 (P-0664). A paid member's plan entry opens BL1 (P-1190,
 * GAP-MOD04-45); a free member's D15 entry waits for D15 (MOD-10-MOB-01). Hidden for now:
 * "Preview as others" (no self-preview endpoint, GAP-MOD04-44). The photo is a `RemoteImage` (expo-image, P-1044), whose cache
 * the app can empty.
 */
export default function MyProfile() {
  // P-1076: the screen's title takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const router = useRouter();
  const online = useIsOnline();
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const meLoad = useLoadState(me);
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: settingsCalls.settings });

  const header = (
    <View className="flex-row items-center justify-between pt-2">
      <Text ref={titleRef} variant="h2" accessibilityRole="header">
        {t('me.title')}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('me.settings')}
        testID="me.settings"
        hitSlop={8}
        onPress={() => router.push('/settings')}
        className="min-h-11 min-w-11 items-center justify-center"
      >
        <Feather name="settings" size={22} color={useThemeColor('fg')} />
      </Pressable>
    </View>
  );

  // P-1167: offline or a load that runs long ends in the error state, never an endless skeleton.
  if (meLoad.waiting) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4" testID="screen.D14">
        {header}
        <View className="mt-6 items-center gap-3" testID="me.loading">
          <Skeleton className="h-28 w-28 rounded-full" />
          <Skeleton className="h-6 w-40 rounded" />
          <Skeleton className="mt-4 h-16 w-full rounded" />
        </View>
      </SafeAreaView>
    );
  }

  if (!me.data) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4" testID="screen.D14">
        {header}
        <View className="mt-6 gap-3">
          <ErrorText testID="me.error">
            {errorText(t, meLoad.error ?? toAppError(me.error))}
          </ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="me.retry"
            onPress={meLoad.retry}
          />
        </View>
      </SafeAreaView>
    );
  }

  const { profile } = me.data;
  const photo = mainPhoto(me.data.media);
  const tier = tierOf(me.data.role);
  const missing = profile ? missingInPlanOrder(profile.strength_hint) : [];
  const element = (key: (typeof missing)[number]) => t(`me.strength.element.${key}`);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D14">
      <ScrollView contentContainerClassName="grow px-4 pb-8">
        {header}
        {online === false ? (
          <Text variant="body-sm" muted className="mt-2" testID="me.offline">
            {t('me.offline')}
          </Text>
        ) : null}

        <View className="mt-6 items-center">
          <Avatar
            uri={photo?.url ?? null}
            ring={settings.data?.show_plan_ring ? RING_COLOUR[tier] : null}
            dashed={tier === 'basic'}
            label={t(photo ? 'me.photo' : 'me.photo.none')}
          />
          <Text variant="title" className="mt-3" testID="me.nickname">
            {profile?.nickname ?? me.data.first_name ?? ''}
          </Text>
          <Text variant="body-sm" muted testID="me.tier">
            {t(`me.tier.${tier}`)}
          </Text>
        </View>
        <View className="mt-4">
          <Button
            label={t('me.edit')}
            variant="secondary"
            testID="me.edit"
            onPress={() => router.push('/profile/edit')}
          />
          {me.data.plan !== 'free' ? (
            <Button
              label={t('settings.plan')}
              variant="ghost"
              testID="me.plan"
              onPress={() => router.push('/billing')}
            />
          ) : null}
        </View>

        {profile ? (
          <View className="mt-6 rounded border border-border p-3.5" testID="me.strength">
            <Text className="font-title">
              {fillMessage(t('me.strength'), { percent: profile.profile_strength })}
            </Text>
            <View
              className="mt-2 h-1.5 overflow-hidden rounded-full bg-border"
              accessibilityRole="progressbar"
              accessibilityValue={{ min: 0, max: 100, now: profile.profile_strength }}
            >
              <View
                className="h-full bg-fg"
                style={{ width: `${profile.profile_strength}%` }}
                testID="me.strength.bar"
              />
            </View>
            {missing.length > 0 ? (
              <Text variant="body-sm" muted className="mt-2" testID="me.strength.hint">
                {missing.length === 1
                  ? fillMessage(t('me.strength.hint.one'), { first: element(missing[0]!) })
                  : fillMessage(t('me.strength.hint.two'), {
                      first: element(missing[0]!),
                      second: element(missing[1]!),
                    })}
              </Text>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

/** The main photo, or the blank avatar, inside the tier ring when the member shows it. */
const Avatar = ({
  uri,
  ring,
  dashed,
  label,
}: {
  uri: string | null;
  ring: (typeof RING_COLOUR)[Tier] | null;
  dashed: boolean;
  label: string;
}) => {
  const ringColour = useThemeColor(ring ?? 'border');
  const blank = useThemeColor('border');
  return (
    <View
      testID="me.avatar"
      accessibilityLabel={label}
      style={{
        width: AVATAR + 8,
        height: AVATAR + 8,
        borderRadius: (AVATAR + 8) / 2,
        borderWidth: ring ? 3 : 0,
        borderStyle: dashed ? 'dashed' : 'solid',
        borderColor: ringColour,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {uri ? (
        <RemoteImage
          uri={uri}
          testID="me.photo"
          style={{ width: AVATAR, height: AVATAR, borderRadius: AVATAR / 2 }}
        />
      ) : (
        <View
          testID="me.photo.none"
          style={{
            width: AVATAR,
            height: AVATAR,
            borderRadius: AVATAR / 2,
            backgroundColor: blank,
          }}
        />
      )}
    </View>
  );
};
