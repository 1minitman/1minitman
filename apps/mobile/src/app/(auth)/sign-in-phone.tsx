import { Button, Text, TextField } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { AuthHeader } from '@/components/auth/auth-header';
import { AuthIcon } from '@/components/auth/auth-icon';
import { ErrorText } from '@/components/feedback';
import { recoveryCalls, toE164 } from '@/lib/auth/recovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, fieldErrorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { useSignInStore } from '@/stores/sign-in';

/**
 * P1 Sign in with your phone (MOD-03-MOB-07; board M-P1). The code goes by text to a verified
 * number with phone sign-in on, and is entered on L3. The answer is the same for every number
 * (GAP-MOD03-37), so the board's "can't sign you in with this number" state is never known here.
 * The number is typed with its country code: the country list comes from `GET /v1/config`, which
 * the app does not read yet (MOD-02-MOB-01; GAP-MOD03-98). Where phone sign-in is off
 * (production, until a SIM-swap signal answers; GAP-MOD03-77) the API refuses with
 * `feature_disabled` and email is offered; L1 links here only once the API says it is on
 * (GAP-MOD03-99).
 */
export default function SignInPhone() {
  const t = useTranslate();
  const router = useRouter();
  const store = useSignInStore();
  const [number, setNumber] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wait = useRetryWait();
  const label = t('auth.phone.number');

  const send = async () => {
    if (busy || wait.waiting) return;
    setFailure(null);
    store.clearSignInNotice();
    const e164 = toE164(number);
    if (!e164) {
      setFieldError(fillMessage(t('error.field.invalid_format'), { label }));
      return;
    }
    setBusy(true);
    setFieldError(null);
    try {
      store.phoneCodeSent(e164, await recoveryCalls.startPhone(e164));
      router.push('/verify-code');
    } catch (thrown) {
      // P-1012: a 422 on the number shows on the field (X2); a 429 holds Send code (X1).
      const error = toAppError(thrown);
      const onField = fieldErrorText(t, error, 'e164', label);
      if (onField) setFieldError(onField);
      else setFailure(errorText(t, error));
      wait.holdFor(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="signInPhone">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} />
          <AuthIcon name="phone" />
          <View className="mt-5 gap-2">
            <Text variant="h1" accessibilityRole="header">
              {t('auth.phone.title')}
            </Text>
            <Text muted>{t('auth.phone.body')}</Text>
          </View>

          <View className="mt-7">
            <TextField
              label={label}
              value={number}
              onChangeText={(value) => {
                setNumber(value);
                setFieldError(null);
              }}
              keyboardType="phone-pad"
              autoComplete="tel"
              textContentType="telephoneNumber"
              hint={t('auth.phone.hint')}
              error={fieldError}
              testID="signInPhone.number"
            />
          </View>
          {failure || store.signInNotice ? (
            <View className="mt-4">
              {/* P-1028 (TRX-804) M5: why a phone sign-in started again here, until the next try. */}
              <ErrorText testID="signInPhone.error">
                {failure ?? store.signInNotice ?? ''}
              </ErrorText>
            </View>
          ) : null}

          <View className="mt-5 rounded bg-surface p-3">
            <Text variant="body-sm" muted>
              {t('auth.phone.note')}
            </Text>
          </View>

          <View className="flex-1" />
          <View className="mt-6 gap-2">
            <Button
              label={t('auth.reset.sendCode')}
              testID="signInPhone.sendCode"
              disabled={busy || wait.waiting || !number.trim()}
              onPress={() => void send()}
            />
            <Button
              label={t('auth.phone.useEmail')}
              variant="ghost"
              testID="signInPhone.useEmail"
              onPress={() => router.back()}
            />
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
