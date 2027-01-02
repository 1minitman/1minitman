import { Button, OtpInput, Text, TextField } from '@1minitman/ui-native';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { WaitBox } from '@/components/wait-box';
import { oauthCalls } from '@/lib/auth/oauth';
import { session } from '@/lib/auth/session';
import { isCompleteCode, signInTokenEnded } from '@/lib/auth/sign-in';
import { linkFor } from '@/lib/auth/sign-in-links';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { useSignInStore } from '@/stores/sign-in';

/**
 * S2 Link Google or Apple to your account (MOD-03-MOB-04; board M-S2). The provider's verified
 * e-mail belongs to an account it is not linked to: nothing is linked until the member proves the
 * account, with its password or a code by e-mail, whichever the API offers (rule 16). Then the
 * provider is linked and the member signed in (L4), or the device confirmed first (L2).
 */
export default function LinkProvider() {
  const t = useTranslate();
  const router = useRouter();
  const pending = useSignInStore((state) => state.providerLink);
  const store = useSignInStore();
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [byCode, setByCode] = useState(false);
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // P-1012 (X3): a cooldown or a 429 holds both actions, the cooldown counted down; a pause
  // opens X1, as on L1.
  const wait = useRetryWait();
  const [countdown, setCountdown] = useState(false);
  const forgot = linkFor('forgot');

  const refuse = (error: ReturnType<typeof toAppError>) => {
    if (error.reason === 'locked' && error.until) {
      store.locked(error.until);
      router.replace('/locked');
      return;
    }
    // P-1028 (TRX-804) M5: a spent or expired link token starts again at L1, whose Google and Apple
    // buttons ask the provider for a new link; the code typed is cleared. An expired code stays
    // here with the code cleared: the member asks for another (coordinator, 25 Dec 2026).
    if (signInTokenEnded(error)) {
      setCode('');
      store.signInEnded(errorText(t, error));
      router.replace('/sign-in');
      return;
    }
    if (error.reason === 'code_expired') setCode('');
    setCountdown(wait.holdFor(error) && error.until !== null);
    setFailure(errorText(t, error));
  };

  if (!pending) return null;
  const { provider, link } = pending;
  const name = t(`auth.provider.${provider}`);
  const withPassword = link.proofs.includes('password') && !byCode;
  const canCode = link.proofs.includes('code');

  const sendCode = async () => {
    if (busy || wait.waiting) return;
    setBusy(true);
    setFailure(null);
    try {
      await oauthCalls.startLinkCode(link.linkToken);
      setByCode(true);
    } catch (thrown) {
      refuse(toAppError(thrown));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (busy || wait.waiting) return;
    setFailure(null);
    setFieldError(null);
    if (withPassword && password === '') {
      setFieldError(fillMessage(t('error.field.required'), { label: t('auth.link.password') }));
      return;
    }
    setBusy(true);
    try {
      const result = await oauthCalls.link(link.linkToken, withPassword ? { password } : { code });
      if (result.kind === 'confirm_device') {
        store.confirmDevice({
          token: result.pendingToken,
          expiresAt: result.pendingExpiresAt,
          channels: result.channels,
        });
        router.push('/verify-device');
        return;
      }
      const begun = await session.begin(result.pair).then(
        () => true,
        () => false,
      );
      store.signedIn(result.newDevice);
      router.replace(begun ? '/signed-in' : '/');
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'invalid_credentials') {
        setPassword('');
        setFieldError(t('auth.signIn.wrongPassword'));
      } else {
        refuse(error);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="linkProvider">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} />
          <View className="mt-5 gap-2">
            <Text variant="h1" accessibilityRole="header">
              {fillMessage(t('auth.link.title'), { provider: name })}
            </Text>
            <Text muted testID="linkProvider.body">
              {fillMessage(t('auth.link.body'), { email: link.emailHint })}
            </Text>
          </View>

          {withPassword ? (
            <View className="mt-7 gap-2">
              <TextField
                label={t('auth.link.password')}
                value={password}
                onChangeText={(value) => {
                  setPassword(value);
                  setFieldError(null);
                }}
                secure
                toggle={{
                  showText: t('auth.signIn.show'),
                  hideText: t('auth.signIn.hide'),
                  showLabel: t('auth.signIn.showPassword'),
                  hideLabel: t('auth.signIn.hidePassword'),
                  testID: 'linkProvider.toggle',
                }}
                revealed={revealed}
                onRevealedChange={setRevealed}
                autoComplete="current-password"
                textContentType="password"
                error={fieldError}
                testID="linkProvider.password"
              />
              {forgot ? (
                <Pressable
                  accessibilityRole="link"
                  testID="linkProvider.forgot"
                  className="min-h-touch justify-center"
                  onPress={() => router.push(forgot as Href)}
                >
                  <Text variant="body-sm" className="font-title underline">
                    {t('auth.signIn.forgot')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {byCode ? (
            <View className="mt-7">
              <OtpInput
                value={code}
                onChangeText={setCode}
                editable={!busy}
                accessibilityLabel={t('auth.resetCode.label')}
                // The keyboard opens on arrival, as on E2 (P-0996): the code can be typed, or the OS's
                // one-time-code suggestion taken, without first tapping the boxes.
                autoFocus
                testID="linkProvider.code"
              />
            </View>
          ) : null}
          {canCode && !byCode ? (
            <Pressable
              accessibilityRole="button"
              className="mt-2 min-h-11 justify-center self-start"
              testID="linkProvider.emailCode"
              disabled={wait.waiting}
              accessibilityState={{ disabled: wait.waiting }}
              onPress={() => void sendCode()}
            >
              <Text variant="body-sm" className="font-title underline">
                {t('auth.link.emailCode')}
              </Text>
            </Pressable>
          ) : null}

          <View className="mt-2 rounded bg-surface p-3">
            <Text variant="body-sm" muted>
              {fillMessage(t('auth.link.note'), { provider: name })}
            </Text>
          </View>
          {failure ? (
            <View className="mt-4">
              {countdown && wait.waiting ? (
                <WaitBox
                  message={failure}
                  secondsLeft={wait.secondsLeft}
                  testID="linkProvider.wait"
                />
              ) : (
                <ErrorText testID="linkProvider.error">{failure}</ErrorText>
              )}
            </View>
          ) : null}

          <View className="flex-1" />
          <View className="mt-6 gap-2">
            <Button
              label={t('auth.link.submit')}
              testID="linkProvider.confirm"
              disabled={busy || wait.waiting || (byCode && !isCompleteCode(code))}
              onPress={() => void confirm()}
            />
            <Button
              label={t('auth.link.notNow')}
              variant="ghost"
              testID="linkProvider.notNow"
              onPress={() => router.back()}
            />
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
