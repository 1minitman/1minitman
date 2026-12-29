import { size } from '@1minitman/tokens';
import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText, errorMessage } from '@/components/sign-up/parts';
import { appInfo } from '@/lib/app-info';
import { toAppError } from '@/lib/errors';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { PUSH_ACCESS_KEY, askForPush, pushToken } from '@/lib/permissions/notifications';
import { registerPushToken } from '@/lib/sign-up/setup-calls';

/** Where C7 returns when it was not opened from another screen: My Specs. */
const HOME_ROUTE = '/specs';

/** One sample notification of the board's picture (decorative: hidden from screen readers). */
const Sample = ({
  when,
  title,
  body,
  faded,
}: {
  when: string;
  title: string;
  body: string;
  faded?: boolean;
}) => {
  const t = useTranslate();
  const mark = useThemeColor('inverse-fg');
  return (
    <View
      className="flex-row items-start gap-3 rounded-sheet bg-bg p-3"
      style={faded ? { opacity: 0.86 } : undefined}
    >
      <View
        className="items-center justify-center rounded-md bg-inverse-bg"
        style={{ width: 38, height: 38 }}
      >
        <PairMark height={25} color={mark} cut="small" />
      </View>
      <View className="flex-1">
        <View className="flex-row justify-between">
          <Text variant="caption" muted className="font-title">
            {t('auth.setUp.notifications.sampleApp')}
          </Text>
          <Text variant="caption" muted className="font-title">
            {when}
          </Text>
        </View>
        <Text variant="body-sm" className="font-title">
          {title}
        </Text>
        <Text variant="body-sm" muted>
          {body}
        </Text>
      </View>
    </View>
  );
};

/**
 * C7 · Notifications (M-C7 board, MOD-03-MOB-05): the push primer. Not part of sign-up: push is
 * asked in context at the first match (MOD-11 rule 11), so it has no progress bar and D5 opens it
 * ("Get notified when … replies", P-1192) while push has never been asked. "Turn on notifications" asks the system, then registers
 * this device's token with what was allowed (`POST /v1/me/push-tokens`; a refusal is registered
 * too, so NT1 can say "Off in phone settings"). Without a token (GAP-MOD03-106) nothing is
 * registered. "Not now" and Back return where it was opened from. The plan's discreet-mode
 * suggestion has no board element (GAP-MOD03-102).
 */
export const NotificationsScreen = ({
  platform = appInfo.platform,
}: {
  platform?: 'ios' | 'android' | undefined;
}) => {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const tap = useHaptic('selection');
  const fg = useThemeColor('fg');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const leave = () => {
    if (router.canGoBack()) router.back();
    else router.replace(HOME_ROUTE);
  };

  const allow = async () => {
    tap();
    setSaving(true);
    setFormError(null);
    try {
      const permission = await askForPush();
      // P-1192: the system has answered, so D5 (under this screen) reads it again and drops its link.
      void queryClient.invalidateQueries({ queryKey: PUSH_ACCESS_KEY });
      const token = await pushToken();
      if (token && platform) {
        await registerPushToken({ token, platform, os_permission: permission });
      }
      leave();
    } catch (thrown) {
      setFormError(errorMessage(t, toAppError(thrown)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="notifications">
      <View className="h-touch flex-row items-center">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('auth.back')}
          onPress={leave}
          className="h-touch min-w-touch items-center justify-center"
          testID="nav.back"
        >
          <Feather name="chevron-left" size={size.icon} color={fg} />
        </Pressable>
      </View>
      <View
        importantForAccessibility="no-hide-descendants"
        className="mt-8 gap-2 rounded-sm bg-sunken px-3 py-5"
        testID="notifications.samples"
      >
        <Sample
          when={t('auth.setUp.notifications.sampleNow')}
          title={t('auth.setUp.notifications.sampleLikeTitle')}
          body={t('auth.setUp.notifications.sampleLikeBody')}
        />
        <Sample
          when={t('auth.setUp.notifications.sampleLater')}
          title={t('auth.setUp.notifications.sampleMatchTitle')}
          body={t('auth.setUp.notifications.sampleMatchBody')}
          faded
        />
      </View>
      <View className="mt-6 flex-1 gap-2">
        <Text variant="label" muted>
          {t('auth.setUp.overline.finish')}
        </Text>
        <Text variant="h1" accessibilityRole="header">
          {t('auth.setUp.notifications.title')}
        </Text>
        <Text muted>{t('auth.setUp.notifications.body')}</Text>
      </View>
      <View className="gap-2">
        {formError ? <ErrorText testID="notifications.error">{formError}</ErrorText> : null}
        <Button
          label={t('auth.setUp.notifications.allow')}
          disabled={saving}
          onPress={() => void allow()}
          testID="notifications.allow"
        />
        <Button
          label={t('auth.setUp.notifications.notNow')}
          variant="ghost"
          disabled={saving}
          onPress={leave}
          testID="notifications.notNow"
        />
      </View>
    </SafeAreaView>
  );
};
