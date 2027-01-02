import { Button, Text, TextField } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useState, useRef, type ComponentRef } from 'react';
import { View, type TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { newPasswordRefusal, recoveryCalls, resetTokenEnded } from '@/lib/auth/recovery';
import { session } from '@/lib/auth/session';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { usePasswordMin } from '@/lib/password-min';
import { useSignInStore } from '@/stores/sign-in';

/**
 * R3 Create a new password (MOD-03-MOB-07; board M-R3). The rules shown are the ones the API
 * applies: the breached-password check, and the minimum length from `GET /v1/config` (P-1189,
 * GAP-MOD03-98; while unknown, the API refuses a short one). Left out, as on the
 * web (GAP-MOD03-85, -98): "Sign me out on other devices" (a reset always ends every other
 * session), the "Letters and numbers" rule (DEC-015) and the strength meter. A spent or expired
 * token starts again at R1.
 */
export default function NewPassword() {
  const t = useTranslate();
  const router = useRouter();
  const token = useSignInStore((state) => state.recovery.token);
  const store = useSignInStore();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const label = t('auth.newPassword.label');
  const minimum = usePasswordMin(label);
  // P-1447: Return moves from one field to the next, then saves.
  const confirmField = useRef<ComponentRef<typeof TextInput>>(null);

  if (!token) return null;
  const mismatch = (confirm !== '' || tried) && confirm !== password;

  const save = async () => {
    if (busy) return;
    setFailure(null);
    if (password === '') {
      setPasswordError(fillMessage(t('error.field.required'), { label }));
      return;
    }
    if (minimum.tooShort(password)) {
      setPasswordError(minimum.shortMessage);
      return;
    }
    if (confirm !== password) {
      setTried(true);
      return;
    }
    setBusy(true);
    setPasswordError(null);
    try {
      const pair = await recoveryCalls.completeReset(token.token, password);
      // The reset signed this phone in; a session that cannot begin leaves the entry route.
      const begun = await session.begin(pair).then(
        () => true,
        () => false,
      );
      store.signedIn(false);
      router.replace(begun ? '/reset/done' : '/');
    } catch (thrown) {
      const error = toAppError(thrown);
      const refusal = newPasswordRefusal(error);
      if (resetTokenEnded(error)) {
        store.resetEnded(t('error.code_expired'));
        router.replace('/reset');
      } else if (refusal === 'breached') {
        setPasswordError(t('error.field.breached'));
      } else if (refusal === 'too_short') {
        // With the number when the config gave it; else the generic wording (as E5).
        setPasswordError(minimum.shortMessage);
      } else {
        setFailure(errorText(t, error));
      }
    } finally {
      setBusy(false);
    }
  };

  const toggle = {
    showText: t('auth.signIn.show'),
    hideText: t('auth.signIn.hide'),
    showLabel: t('auth.newPassword.showAll'),
    hideLabel: t('auth.newPassword.hideAll'),
    testID: 'newPassword.toggle',
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="newPassword">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} />
          <View className="mt-6 gap-2">
            <Text variant="h1" accessibilityRole="header">
              {t('auth.newPassword.title')}
            </Text>
            <Text muted>{t('auth.newPassword.body')}</Text>
          </View>

          <View className="mt-7 gap-2">
            <TextField
              label={label}
              value={password}
              onChangeText={(value) => {
                setPassword(value);
                setPasswordError(null);
              }}
              secure
              toggle={toggle}
              revealed={revealed}
              onRevealedChange={setRevealed}
              autoComplete="new-password"
              textContentType="newPassword"
              maxLength={1024}
              error={passwordError}
              returnKeyType="next"
              submitBehavior="submit"
              onSubmitEditing={() => confirmField.current?.focus()}
              testID="newPassword.input"
            />
            <View className="gap-1" testID="newPassword.rules">
              {minimum.rule ? (
                <Text variant="body-sm" muted testID="newPassword.ruleLength">
                  {minimum.rule}
                </Text>
              ) : null}
              <Text variant="body-sm" muted>
                {t('auth.newPassword.ruleBreached')}
              </Text>
            </View>
          </View>

          <View className="mt-5">
            <TextField
              label={t('auth.newPassword.confirm')}
              value={confirm}
              onChangeText={setConfirm}
              secure
              revealed={revealed}
              autoComplete="new-password"
              textContentType="newPassword"
              maxLength={1024}
              error={mismatch ? t('auth.newPassword.mismatch') : null}
              ref={confirmField}
              returnKeyType="done"
              onSubmitEditing={() => void save()}
              testID="newPassword.confirm"
            />
          </View>
          {failure ? (
            <View className="mt-4">
              <ErrorText testID="newPassword.error">{failure}</ErrorText>
            </View>
          ) : null}

          <View className="flex-1" />
          <View className="mt-6">
            <Button
              label={t('auth.newPassword.save')}
              testID="newPassword.save"
              disabled={busy}
              onPress={() => void save()}
            />
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
