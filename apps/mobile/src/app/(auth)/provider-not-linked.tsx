import { Button, Text } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ProviderSheet, useProviderSignIn } from '@/components/auth/provider-sign-in';
import { ErrorText } from '@/components/feedback';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { useSignInStore } from '@/stores/sign-in';

/**
 * S1·E No account uses this Google or Apple login (MOD-03-MOB-04; board M-S1E). Accounts are never
 * merged by themselves (rule 16): the member signs in with e-mail and links the provider from
 * inside. "Try another … account" opens the provider again. The board names the provider's e-mail,
 * which the API's answer does not carry, so the body is provisional, and "I'm new, join with …"
 * waits for the sign-up boards A5·E and OB4 (GAP-MOD03-107).
 */
export default function ProviderNotLinked() {
  const t = useTranslate();
  const router = useRouter();
  const provider = useSignInStore((state) => state.notLinked);
  const flow = useProviderSignIn();

  if (!provider) return null;
  const name = t(`auth.provider.${provider}`);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="providerNotLinked">
      <ScrollView contentContainerClassName="grow px-4 pb-4">
        <AuthHeader onBack={() => router.back()} />
        <View className="mt-5 gap-2">
          <Text variant="h1" accessibilityRole="header">
            {fillMessage(t('auth.notLinked.title'), { provider: name })}
          </Text>
          <Text muted>{fillMessage(t('auth.notLinked.body'), { provider: name })}</Text>
        </View>
        <View className="mt-6 gap-1 rounded bg-surface p-3">
          <Text variant="body-sm" className="font-title">
            {t('auth.notLinked.whyTitle')}
          </Text>
          <Text variant="body-sm" muted>
            {fillMessage(t('auth.notLinked.whyBody'), { provider: name })}
          </Text>
        </View>
        {flow.failure ? (
          <View className="mt-4">
            <ErrorText testID="providerNotLinked.error">{flow.failure}</ErrorText>
          </View>
        ) : null}

        <View className="flex-1" />
        <View className="mt-6 gap-2">
          <Button
            label={t('auth.notLinked.useEmail')}
            testID="providerNotLinked.useEmail"
            onPress={() => router.replace('/sign-in')}
          />
          <Button
            label={fillMessage(t('auth.notLinked.tryAnother'), { provider: name })}
            variant="secondary"
            testID="providerNotLinked.tryAnother"
            disabled={flow.pending !== null}
            onPress={() => void flow.start(provider)}
          />
        </View>
      </ScrollView>
      <ProviderSheet provider={flow.pending} onCancel={flow.cancel} />
    </SafeAreaView>
  );
}
