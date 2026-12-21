import { Button, Text } from '@1minitman/ui-native';
import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useConfigStore } from '@/lib/config';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { chooseLocale, deviceRegion, offeredLocales, suggestedLocale } from '@/lib/language';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * OB2 Choose your language (MOD-02-MOB-03, P-0733; plan §7). A sheet (a form sheet on phones,
 * centred on tablets) with a real radio per offered language, each in its own name; the one for
 * the device's region is marked "Suggested" (device region, GAP-MOD02-149; never sent or kept). A
 * choice applies at once, and for a signed-in member becomes `users.locale`.
 */
export default function Language() {
  const t = useTranslate();
  const router = useRouter();
  const select = useHaptic('selection');
  const config = useConfigStore((state) => state.config);
  const current = usePreferencesStore((state) => state.locale);
  // The region is read once, here, to mark one row; nothing else sees it.
  const [suggested] = useState(() => suggestedLocale(config, deviceRegion()));

  return (
    <SafeAreaView edges={['bottom']} className="flex-1 bg-bg px-4 pt-4" testID="screen.OB2">
      <Stack.Screen options={{ presentation: 'formSheet', headerShown: false }} />
      <Text variant="h3" accessibilityRole="header">
        {t('ob2.title')}
      </Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={t('ob2.title')} className="mt-4">
        {offeredLocales(config).map((locale) => {
          const on = locale.code === current;
          return (
            <Pressable
              key={locale.code}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLanguage={locale.code}
              onPress={() => {
                if (on) return;
                select();
                chooseLocale(locale.code);
              }}
              className="min-h-touch flex-row items-center justify-between border-b border-border py-2"
              testID={`ob2.locale.${locale.code}`}
            >
              <View className="flex-row items-center gap-2">
                <Text>{locale.native_name}</Text>
                {locale.code === suggested ? (
                  <Text variant="caption" muted testID="ob2.suggested">
                    {t('ob2.suggested')}
                  </Text>
                ) : null}
              </View>
              <View
                className={`h-5 w-5 rounded-full border-2 border-fg ${on ? 'bg-fg' : ''}`}
                importantForAccessibility="no"
              />
            </Pressable>
          );
        })}
      </View>
      <View className="mt-6">
        <Button label={t('ob2.done')} onPress={() => router.back()} testID="ob2.done" />
      </View>
    </SafeAreaView>
  );
}
