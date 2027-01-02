import { Button, Text, TextField } from '@1minitman/ui-native';
import { useRouter, type Href } from 'expo-router';
import { useState, useRef, type ComponentRef } from 'react';
import { Pressable, View, type TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { AuthHeader } from '@/components/auth/auth-header';
import { ProviderSheet, useProviderSignIn } from '@/components/auth/provider-sign-in';
import { ErrorText } from '@/components/feedback';
import { linkFor, phoneSignInLink } from '@/lib/auth/sign-in-links';
import { session } from '@/lib/auth/session';
import { signInCalls } from '@/lib/auth/sign-in';
import { useConfigSection } from '@/lib/config';
import { toAppError, type AppError } from '@/lib/errors';
import { errorText, fieldErrorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { useSignInStore } from '@/stores/sign-in';

/**
 * L1 Sign in, and L1·E Wrong password (MOD-03-MOB-06; boards M-L1, M-L1E). E-mail and password;
 * a known device signs in (L4), an unseen one confirms by code (L2), a lockout opens X1. L1·E's
 * line about tries left is not shown: the API's `invalid_credentials` carries no count (the web
 * app does the same). Links to screens other tasks build (Forgot, Google and Apple, Create an
 * account) appear only once their route exists (`linkFor`); "Sign in with phone" (P1) only while
 * the public config turns it on (`sign_in.phone`, P-0881).
 */
export default function SignIn() {
  const t = useTranslate();
  const router = useRouter();
  const store = useSignInStore();
  const [email, setEmail] = useState(store.email);
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [wrong, setWrong] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // P-1012: the refusal itself, for its field errors (422) and its wait (429).
  const [refused, setRefused] = useState<AppError | null>(null);
  const wait = useRetryWait();
  const [busy, setBusy] = useState(false);

  const forgot = linkFor('forgot');
  const phone = phoneSignInLink(useConfigSection('sign_in'));
  const google = linkFor('google');
  const apple = linkFor('apple');
  const signUp = linkFor('signUp');
  const go = (route: string) => router.push(route as Href);
  // Google and Apple (MOD-03-MOB-04): S1 while the provider's sheet is open, then S2, S1·E, L2 or L4.
  const provider = useProviderSignIn();

  // P-1447: Return moves from one field to the next, then signs in when both are filled.
  const passwordField = useRef<ComponentRef<typeof TextInput>>(null);
  const submit = async () => {
    if (busy || wait.waiting) return;
    setBusy(true);
    setFailure(null);
    setRefused(null);
    store.clearSignInNotice();
    store.setEmail(email.trim());
    try {
      const result = await signInCalls.login(email, password);
      if (result.kind === 'confirm_device') {
        store.confirmDevice({
          token: result.pendingToken,
          expiresAt: result.pendingExpiresAt,
          channels: result.channels,
        });
        router.push('/verify-device');
        return;
      }
      // A session that cannot begin (its `me` failed) leaves the entry route to decide.
      const begun = await session.begin(result.pair).then(
        () => true,
        () => false,
      );
      store.signedIn(result.newDevice);
      router.replace(begun ? '/signed-in' : '/');
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'locked' && error.until) {
        store.locked(error.until);
        router.replace('/locked');
      } else if (error.reason === 'invalid_credentials') {
        setPassword('');
        setWrong(true);
      } else {
        setRefused(error);
        wait.holdFor(error);
        setFailure(errorText(t, error));
      }
    } finally {
      setBusy(false);
    }
  };

  const toggle = {
    showText: t('auth.signIn.show'),
    hideText: t('auth.signIn.hide'),
    showLabel: t('auth.signIn.showPassword'),
    hideLabel: t('auth.signIn.hidePassword'),
    testID: 'signIn.password.toggle',
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="signIn">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={router.canGoBack() ? () => router.back() : null} />
          <View className="mt-6 gap-2">
            <Text variant="h1" accessibilityRole="header">
              {t('auth.signIn.title')}
            </Text>
            <Text muted>{t('auth.signIn.subtitle')}</Text>
          </View>

          <View className="mt-8 gap-5">
            <TextField
              label={t('auth.signIn.email')}
              value={email}
              onChangeText={(value) => {
                setEmail(value);
                setRefused(null);
              }}
              error={fieldErrorText(t, refused, 'email', t('auth.signIn.email'))}
              autoComplete="email"
              textContentType="emailAddress"
              keyboardType="email-address"
              autoCapitalize="none"
              returnKeyType="next"
              submitBehavior="submit"
              onSubmitEditing={() => passwordField.current?.focus()}
              testID="signIn.email"
            />
            <View className="gap-2">
              <TextField
                label={t('auth.signIn.password')}
                value={password}
                onChangeText={(value) => {
                  setPassword(value);
                  setWrong(false);
                  setRefused(null);
                }}
                secure
                toggle={toggle}
                revealed={revealed}
                onRevealedChange={setRevealed}
                autoComplete="current-password"
                textContentType="password"
                error={
                  wrong
                    ? t('auth.signIn.wrongPassword')
                    : fieldErrorText(t, refused, 'password', t('auth.signIn.password'))
                }
                ref={passwordField}
                returnKeyType="go"
                onSubmitEditing={() => (email.trim() && password ? void submit() : undefined)}
                testID="signIn.password"
              />
              {forgot && !wrong ? (
                <Pressable
                  accessibilityRole="link"
                  testID="signIn.forgot"
                  onPress={() => go(forgot)}
                  className="min-h-touch justify-center"
                >
                  <Text variant="body-sm" className="font-title underline">
                    {t('auth.signIn.forgot')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          {failure || provider.failure || store.signInNotice ? (
            <View className="mt-4">
              {/* P-1028 (TRX-804) M5: why a sign-in started again here, until the next try. */}
              <ErrorText testID="signIn.error">
                {failure ?? provider.failure ?? store.signInNotice ?? ''}
              </ErrorText>
            </View>
          ) : null}

          <View className="mt-7 gap-3">
            <Button
              label={t('auth.signIn.submit')}
              testID="signIn.submit"
              disabled={busy || wait.waiting || !email.trim() || !password}
              onPress={() => void submit()}
            />
            {wrong && forgot ? (
              <Button
                label={t('auth.signIn.resetPassword')}
                variant="secondary"
                testID="signIn.reset"
                onPress={() => go(forgot)}
              />
            ) : null}
            {!wrong && (phone || google || apple) ? (
              <>
                <Text
                  variant="label"
                  className="mt-1 text-center text-fg-3"
                  accessibilityElementsHidden
                >
                  {t('auth.signIn.orWith')}
                </Text>
                {phone ? (
                  <Button
                    label={t('auth.signIn.phone')}
                    variant="secondary"
                    testID="signIn.phone"
                    onPress={() => go(phone)}
                  />
                ) : null}
                <View className="flex-row gap-2">
                  {google ? (
                    <View className="flex-1">
                      <Button
                        label={t('auth.provider.google')}
                        variant="secondary"
                        testID="signIn.google"
                        disabled={provider.waiting}
                        onPress={() => void provider.start('google')}
                      />
                    </View>
                  ) : null}
                  {apple ? (
                    <View className="flex-1">
                      <Button
                        label={t('auth.provider.apple')}
                        variant="secondary"
                        testID="signIn.apple"
                        disabled={provider.waiting}
                        onPress={() => void provider.start('apple')}
                      />
                    </View>
                  ) : null}
                </View>
                <Text variant="caption" className="text-center text-fg-3">
                  {t('auth.signIn.providersNote')}
                </Text>
              </>
            ) : null}
          </View>

          <View className="flex-1" />
          {wrong && (google || apple) ? (
            <Text variant="body-sm" muted className="mt-6 text-center">
              {t('auth.signIn.providerInstead')}{' '}
              <Text
                variant="body-sm"
                accessibilityRole="link"
                className="font-title underline"
                testID="signIn.useProvider"
                onPress={() => setWrong(false)}
              >
                {t('auth.signIn.useThatInstead')}
              </Text>
            </Text>
          ) : null}
          {!wrong && signUp ? (
            <Text variant="body-sm" muted className="mt-6 text-center">
              {t('auth.signIn.newMember')}{' '}
              <Text
                variant="body-sm"
                accessibilityRole="link"
                className="font-title underline"
                testID="signIn.createAccount"
                onPress={() => go(signUp)}
              >
                {t('auth.signIn.createAccount')}
              </Text>
            </Text>
          ) : null}
        </KeyboardScrollView>
      </KeyboardSafe>
      <ProviderSheet provider={provider.pending} onCancel={provider.cancel} />
    </SafeAreaView>
  );
}
