import { Button, Text } from '@1minitman/ui-native';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { linkFor } from '@/lib/auth/sign-in-links';
import { channelsInOrder, signInCalls, type CodeChannel } from '@/lib/auth/sign-in';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { messageOr, useTranslate } from '@/lib/i18n';
import { useSignInStore } from '@/stores/sign-in';

const LABEL = {
  sms: 'auth.channel.sms',
  whatsapp: 'auth.channel.whatsapp',
  email: 'auth.channel.email',
  voice: 'auth.channel.voice',
} as const;

/**
 * L2 Confirm it's you (MOD-03-MOB-06; board M-L2): the channels the API offers for this account
 * (`channels`; a phone only once verified), in the board's order, the first chosen. The masked
 * address arrives with the code (L3), so the options show the channel only. "I can't use any of
 * these" appears once help exists (H1, MOD-05).
 */
export default function VerifyDevice() {
  const t = useTranslate();
  const router = useRouter();
  const pending = useSignInStore((state) => state.pending);
  const codeSent = useSignInStore((state) => state.codeSent);
  const channels = channelsInOrder(pending?.channels ?? []);
  const [channel, setChannel] = useState<CodeChannel | null>(channels[0] ?? null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const help = linkFor('help');

  const send = async () => {
    if (!pending || !channel || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      codeSent(channel, await signInCalls.startDevice(pending.token, channel));
      router.push('/verify-code');
    } catch (thrown) {
      setFailure(messageOr(t, messageKeyFor(toAppError(thrown)), 'error.internal'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="verifyDevice">
      <ScrollView contentContainerClassName="grow px-4 pb-4">
        <AuthHeader onBack={() => router.back()} />
        <View className="mt-5 gap-2">
          <Text variant="h1" accessibilityRole="header">
            {t('auth.confirmDevice.title')}
          </Text>
          <Text muted>{t('auth.confirmDevice.body')}</Text>
        </View>

        <View
          className="mt-7 gap-3"
          accessibilityRole="radiogroup"
          accessibilityLabel={t('auth.confirmDevice.sendBy')}
        >
          {channels.map((option) => {
            const on = option === channel;
            return (
              <Pressable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                testID={`verifyDevice.method.${option}`}
                onPress={() => setChannel(option)}
                className={`min-h-[72px] flex-row items-center gap-3.5 rounded px-4 py-3 ${
                  on ? 'border-2 border-fg' : 'border border-border-strong'
                }`}
              >
                <Text variant="title" className="flex-1">
                  {t(LABEL[option])}
                </Text>
                <View
                  className={`h-6 w-6 rounded-full ${on ? 'bg-fg' : 'border-2 border-border-strong'}`}
                  accessibilityElementsHidden
                />
              </Pressable>
            );
          })}
        </View>

        <View className="mt-5 flex-row gap-2.5 rounded bg-surface p-3">
          <Text variant="body-sm" muted className="flex-1">
            {t('auth.confirmDevice.alert')}
          </Text>
        </View>

        {failure ? (
          <View className="mt-4">
            <ErrorText testID="verifyDevice.error">{failure}</ErrorText>
          </View>
        ) : null}

        <View className="flex-1" />
        <View className="mt-6 gap-2">
          <Button
            label={t('auth.confirmDevice.send')}
            testID="verifyDevice.sendCode"
            disabled={busy || !channel}
            onPress={() => void send()}
          />
          {help ? (
            <Button
              label={t('auth.confirmDevice.cantUse')}
              variant="ghost"
              testID="verifyDevice.help"
              onPress={() => router.push(help as Href)}
            />
          ) : null}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
