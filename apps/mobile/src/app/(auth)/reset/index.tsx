import { Button, Text, TextField } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { AuthIcon } from '@/components/auth/auth-icon';
import { ErrorText } from '@/components/feedback';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { WaitBox } from '@/components/wait-box';
import { recoveryCalls } from '@/lib/auth/recovery';
import { toAppError } from '@/lib/errors';
import { errorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { useSignInStore } from '@/stores/sign-in';

/**
 * R1 Reset your password (MOD-03-MOB-07; board M-R1). The answer is the same for every address
 * (rule 4), so R2 opens whether or not the address has an account. The board's note about Google
 * and Apple waits for those buttons (MOD-03-MOB-04; GAP-MOD03-98). A reset that ended at R3 (a
 * spent token) comes back here with its reason. P-1447: the screen makes room for the keyboard,
 * so Send code stays above it, and Return in the e-mail field sends the code once there is an
 * address, as Send code does (P-1468).
 */
export default function ResetStart() {
  const t = useTranslate();
  const router = useRouter();
  const store = useSignInStore();
  const [email, setEmail] = useState(store.email);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // P-1012 (X3): a pause's or cooldown's countdown, or a 429's wait, holds Send code.
  const wait = useRetryWait();
  const [countdown, setCountdown] = useState(false);
  const notice = store.recoveryNotice;

  const send = async () => {
    if (busy || wait.waiting) return;
    setBusy(true);
    setFailure(null);
    store.clearRecoveryNotice();
    try {
      store.resetStarted(email.trim(), await recoveryCalls.startReset(email));
      router.push('/reset/code');
    } catch (thrown) {
      const error = toAppError(thrown);
      const held = wait.holdFor(error);
      setCountdown(held && error.until !== null);
      setFailure(errorText(t, error));
    } finally {
      setBusy(false);
    }
  };

  const message = failure ?? notice;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="reset">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} />
          <AuthIcon name="key" />
          <View className="mt-5 gap-2">
            <Text variant="h1" accessibilityRole="header">
              {t('auth.reset.title')}
            </Text>
            <Text muted>{t('auth.reset.body')}</Text>
          </View>

          <View className="mt-8">
            <TextField
              label={t('auth.signIn.email')}
              value={email}
              onChangeText={setEmail}
              autoComplete="email"
              textContentType="emailAddress"
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="send"
              onSubmitEditing={() => (email.trim() ? void send() : undefined)}
              testID="reset.email"
            />
          </View>
          {message ? (
            <View className="mt-4">
              {countdown && wait.waiting && failure ? (
                <WaitBox message={failure} secondsLeft={wait.secondsLeft} testID="reset.wait" />
              ) : (
                <ErrorText testID="reset.error">{message}</ErrorText>
              )}
            </View>
          ) : null}

          <View className="flex-1" />
          <View className="mt-6 gap-2">
            <Button
              label={t('auth.reset.sendCode')}
              testID="reset.sendCode"
              disabled={busy || wait.waiting || !email.trim()}
              onPress={() => void send()}
            />
            <Button
              label={t('auth.reset.backToSignIn')}
              variant="ghost"
              testID="reset.backToSignIn"
              onPress={() => router.back()}
            />
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
