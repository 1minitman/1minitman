import { Button, TextField } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { WaitBox } from '@/components/wait-box';
import { sendCode } from '@/lib/sign-up/calls';
import { emailRefusal, looksLikeEmail } from '@/lib/sign-up/rules';
import { useSignUpStore } from '@/stores/sign-up';
import { errorMessage, SignUpFrame } from './parts';

/**
 * E1 · Your email (MOD-03-MOB-03). States: ready, temporary email. "Already registered" is told
 * at E2 after the code, so this screen never says whether an address has an account
 * (GAP-MOD03-47, rule 4). Send code → `POST /v1/auth/email/start` → E2.
 */
export const EmailScreen = () => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const [email, setEmail] = useState(useSignUpStore.getState().sent?.email ?? '');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // P-1012 (X3): a cooldown's countdown, or a 429's wait, holds Continue until it ends.
  const wait = useRetryWait();
  const [countdown, setCountdown] = useState(false);
  const label = t('auth.signUp.email.label');
  const invalid = fillMessage(t('error.field.invalid_format'), { label });

  const submit = async () => {
    tap();
    if (wait.waiting) return;
    // 1MM-STD-21 §6: the shape only; the API decides the rest.
    if (!looksLikeEmail(email)) {
      setError(invalid);
      return;
    }
    setSending(true);
    setError(null);
    try {
      await sendCode(email);
      router.push('/email/confirm');
    } catch (thrown) {
      const failure = toAppError(thrown);
      const refusal = emailRefusal(failure);
      setCountdown(wait.holdFor(failure) && failure.until !== null);
      setError(
        refusal === 'temporary'
          ? t('auth.signUp.email.temporary')
          : refusal === 'invalid'
            ? invalid
            : errorMessage(t, failure),
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <SignUpFrame
      step={1}
      title={t('auth.signUp.email.title')}
      body={t('auth.signUp.email.body')}
      testID="signUpEmail"
      footer={
        <Button
          label={t('auth.signUp.email.submit')}
          disabled={sending || wait.waiting}
          onPress={() => void submit()}
          testID="signUpEmail.continue"
        />
      }
    >
      <TextField
        label={label}
        hint={t('auth.signUp.email.hint')}
        error={countdown && wait.waiting ? null : error}
        value={email}
        onChangeText={(next) => {
          setEmail(next);
          if (error) setError(null);
        }}
        keyboardType="email-address"
        autoComplete="email"
        textContentType="emailAddress"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="send"
        onSubmitEditing={() => void submit()}
        nativeID="signup-email"
        testID="signUpEmail.input"
      />
      {countdown && wait.waiting && error ? (
        <WaitBox message={error} secondsLeft={wait.secondsLeft} testID="signUpEmail.wait" />
      ) : null}
    </SignUpFrame>
  );
};
