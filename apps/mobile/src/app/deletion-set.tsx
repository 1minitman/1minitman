import { Button, Text } from '@1minitman/ui-native';
import { Redirect, Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { session } from '@/lib/auth/session';
import { useDeletionDraft } from '@/lib/deletion';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { endDateOf } from '@/lib/standing';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * AS4 "Your account will be deleted" (MOD-16-MOB-03, P-1433; plan §3 AS4 and §7): the date AS3's
 * request answered, in the member's language, and how to change their mind (sign in before then).
 * The date is held in memory by AS3's success in this launch and never read from the route, so a
 * link to this screen shows nothing and does nothing: it goes to the entry. The server has already
 * revoked every session, so this screen calls nothing: Close clears this device and goes to A1.
 * No back gesture: the deletion is set. It is a public route so the session the server ended
 * never takes it away before Close. Coordinator ruling: default layout, no board. Copy:
 * placeholders (GAP-MOD16-70).
 */
export default function DeletionScheduled() {
  const t = useTranslate();
  const router = useRouter();
  const locale = usePreferencesStore((state) => state.locale);
  const held = useDeletionDraft((state) => state.scheduledFor);
  const closed = useDeletionDraft((state) => state.closed);
  const [closing, setClosing] = useState(false);

  // Only AS3's success in this launch leads here; anything else (a link) goes to the entry, and
  // nothing is shown or done.
  if (!held) return <Redirect href="/" />;
  const date = endDateOf(held, locale);

  const close = async () => {
    setClosing(true);
    await session.signOut();
    closed();
    router.replace('/');
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.AS4">
      <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
      <View className="flex-1 justify-center gap-4 px-4">
        <Text variant="h2" accessibilityRole="header" testID="as4.title">
          {t('deletion.as4.title')}
        </Text>
        <Text testID="as4.date">{fillMessage(t('deletion.as4.date'), { date })}</Text>
        <Text muted testID="as4.hint">
          {t('deletion.as4.hint')}
        </Text>
      </View>
      <View className="px-4 pb-6">
        <Button
          label={t('deletion.as4.close')}
          onPress={() => void close()}
          disabled={closing}
          testID="as4.close"
        />
      </View>
    </SafeAreaView>
  );
}
