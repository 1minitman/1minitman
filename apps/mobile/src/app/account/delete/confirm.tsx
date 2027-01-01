import { Button, Text, TextField } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { WaitBox } from '@/components/wait-box';
import { confirmMatches, deletionCalls, useDeletionDraft } from '@/lib/deletion';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { uuidv7 } from '@/lib/id';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { reauthCalls } from '@/lib/reauth';
import { useRetryWait } from '@/lib/use-wait';

type Mode = 'password' | 'code';

/**
 * AS3 "Confirm it's you" (MOD-16-MOB-03, P-1433; plan §3 AS3 and §7): the password, or a code
 * e-mailed on request (rule 25's re-authentication, as H6's export), and "Type DELETE to confirm",
 * which the app checks and never sends (ruling Q9). Then `POST /v1/me/deletion` with AS2's answers
 * under one `Idempotency-Key`, so a retry answers the first result. A wrong password or code is
 * said on its field; a lockout or a 429 holds the button with the countdown. "Continue with Google
 * or Apple" joins once those sign-ins exist (MOD-03-MOB-04). Coordinator ruling: default layout,
 * no board. Copy: placeholders (GAP-MOD16-70).
 */
export default function ConfirmDeletion() {
  const t = useTranslate();
  const router = useRouter();
  const online = useIsOnline();
  const draft = useDeletionDraft((state) => state.draft);
  const clearDraft = useDeletionDraft((state) => state.clear);
  const [key] = useState(() => uuidv7());
  const [mode, setMode] = useState<Mode>('password');
  const [secret, setSecret] = useState('');
  const [typed, setTyped] = useState('');
  const [codeHint, setCodeHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<string | null>(null);
  const wait = useRetryWait();
  const [countdown, setCountdown] = useState(false);

  const say = (thrown: unknown, onSecret = false) => {
    const failure = toAppError(thrown);
    setCountdown(wait.holdFor(failure) && failure.until !== null);
    if (onSecret && (failure.reason === 'invalid_credentials' || failure.reason === 'code_wrong')) {
      setSecretError(errorText(t, failure));
    } else setError(errorText(t, failure));
  };

  const confirm = async () => {
    const value = secret;
    setSecret('');
    setBusy(true);
    setError(null);
    setSecretError(null);
    try {
      await (mode === 'password' ? reauthCalls.password(value) : reauthCalls.code(value));
    } catch (thrown) {
      setBusy(false);
      say(thrown, true);
      return;
    }
    try {
      const scheduled = await deletionCalls.request(draft, key);
      clearDraft();
      router.replace({
        pathname: '/deletion-set',
        params: { at: scheduled.scheduled_for },
      });
    } catch (thrown) {
      setBusy(false);
      say(thrown);
    }
  };

  const sendCode = async () => {
    setBusy(true);
    setError(null);
    try {
      const sent = await reauthCalls.start();
      setMode('code');
      setSecret('');
      setCodeHint(sent.destination_hint);
    } catch (thrown) {
      say(thrown);
    } finally {
      setBusy(false);
    }
  };

  const ready = online && !busy && !wait.waiting && secret.trim() !== '' && confirmMatches(typed);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.AS3">
      <View className="px-4">
        <AuthHeader title={t('deletion.as3.title')} onBack={() => router.back()} />
      </View>
      <KeyboardSafe>
        <KeyboardScrollView contentContainerClassName="gap-4 px-4 pb-10">
          <Text>
            {mode === 'password'
              ? t('deletion.as3.password')
              : codeHint
                ? fillMessage(t('deletion.as3.code'), { destination: codeHint })
                : t('deletion.as3.codeNoHint')}
          </Text>
          <TextField
            label={t(mode === 'password' ? 'deletion.as3.passwordLabel' : 'deletion.as3.codeLabel')}
            value={secret}
            onChangeText={(next) => {
              setSecret(next);
              setSecretError(null);
            }}
            error={secretError}
            secure={mode === 'password'}
            autoComplete={mode === 'password' ? 'current-password' : 'one-time-code'}
            textContentType={mode === 'password' ? 'password' : 'oneTimeCode'}
            keyboardType={mode === 'password' ? 'default' : 'number-pad'}
            maxLength={mode === 'password' ? 1024 : 16}
            testID="as3.secret"
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => void sendCode()}
            disabled={busy || wait.waiting || !online}
            className="min-h-11 justify-center"
            testID="as3.sendCode"
          >
            <Text className="text-fg underline">
              {t(mode === 'password' ? 'deletion.as3.sendCode' : 'deletion.as3.resendCode')}
            </Text>
          </Pressable>
          <TextField
            label={t('deletion.as3.typeLabel')}
            value={typed}
            onChangeText={setTyped}
            autoCapitalize="characters"
            autoCorrect={false}
            autoComplete="off"
            maxLength={16}
            testID="as3.type"
          />
          {!online ? (
            <Text variant="body-sm" muted testID="as3.offline">
              {t('error.no_connection')}
            </Text>
          ) : null}
          {error && countdown && wait.waiting ? (
            <WaitBox message={error} secondsLeft={wait.secondsLeft} testID="as3.wait" />
          ) : error ? (
            <ErrorText testID="as3.error">{error}</ErrorText>
          ) : null}
          <Button
            label={t('deletion.as3.confirm')}
            onPress={() => void confirm()}
            disabled={!ready}
            testID="as3.confirm"
          />
          <Button
            label={t('deletion.as3.cancel')}
            variant="ghost"
            onPress={() => router.back()}
            disabled={busy}
            testID="as3.cancel"
          />
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
