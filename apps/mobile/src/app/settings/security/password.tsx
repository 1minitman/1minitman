import { Button, Text, TextField } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { useState, useRef, type ComponentRef } from 'react';
import { Pressable, Switch, View, type TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { newPasswordRefusal } from '@/lib/auth/recovery';
import { securityCalls, SESSIONS_KEY } from '@/lib/auth/security';
import { linkFor } from '@/lib/auth/sign-in-links';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { usePasswordMin } from '@/lib/password-min';
import { useRetryWait } from '@/lib/use-wait';
import { WaitBox } from '@/components/wait-box';

/**
 * PM7 Change password (MOD-03-MOB-08; board M-PM7). The current password, the new one and "Sign
 * out of my other devices", on by default as the API asks (it has no default). The rules shown are
 * the ones the API applies: the minimum length from `GET /v1/config` (P-1189, GAP-MOD03-98; not
 * shown while unknown) and the breached-password check. As on R3 (DEC-015, GAP-MOD03-11), no "Letters and numbers" rule
 * and no meter. A password retired by "It wasn't me" changes only through reset (R1).
 */
export default function ChangePassword() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [signOutOthers, setSignOutOthers] = useState(true);
  const [currentError, setCurrentError] = useState<string | null>(null);
  const [nextError, setNextError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const forgot = linkFor('forgot');
  const minimum = usePasswordMin(t('changePassword.new'));
  // The polite live-region line is said on both platforms (P-1076: the kit's Text announces on iOS).

  // P-1012 (X3): a pause after wrong tries (423), or a 429, holds Save; the pause is counted down.
  const wait = useRetryWait();
  const [countdown, setCountdown] = useState(false);

  // P-1447: Return moves from one field to the next, then saves.
  const newField = useRef<ComponentRef<typeof TextInput>>(null);
  const save = async () => {
    if (busy || wait.waiting) return;
    setFailure(null);
    setSaved(false);
    const required = (label: string) => fillMessage(t('error.field.required'), { label });
    const missingCurrent = current === '' ? required(t('changePassword.current')) : null;
    const missingNext = next === '' ? required(t('changePassword.new')) : null;
    const shortNext = !missingNext && minimum.tooShort(next) ? minimum.shortMessage : null;
    setCurrentError(missingCurrent);
    setNextError(missingNext ?? shortNext);
    if (missingCurrent || missingNext || shortNext) return;
    setBusy(true);
    try {
      await securityCalls.changePassword(current, next, signOutOthers);
      setSaved(true);
      setCurrent('');
      setNext('');
      if (signOutOthers) await queryClient.invalidateQueries({ queryKey: SESSIONS_KEY });
    } catch (thrown) {
      const error = toAppError(thrown);
      const refusal = newPasswordRefusal(error);
      if (error.reason === 'invalid_credentials') {
        setCurrentError(t('changePassword.wrongCurrent'));
      } else if (refusal === 'breached') {
        setNextError(t('error.field.breached'));
      } else if (refusal === 'too_short') {
        setNextError(minimum.shortMessage);
      } else {
        setCountdown(wait.holdFor(error) && error.until !== null);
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
    testID: 'changePassword.toggle',
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="changePassword">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} title={t('changePassword.title')} />

          <View className="mt-4 gap-1.5">
            <TextField
              label={t('changePassword.current')}
              value={current}
              onChangeText={(value) => {
                setCurrent(value);
                setCurrentError(null);
              }}
              secure
              revealed={revealed}
              autoComplete="current-password"
              textContentType="password"
              maxLength={1024}
              error={currentError}
              returnKeyType="next"
              submitBehavior="submit"
              onSubmitEditing={() => newField.current?.focus()}
              testID="changePassword.current"
            />
            {forgot ? (
              <Pressable
                accessibilityRole="link"
                testID="changePassword.forgot"
                className="min-h-touch justify-center"
                onPress={() => router.push(forgot as Href)}
              >
                <Text variant="body-sm" className="font-title text-fg-2 underline">
                  {t('changePassword.forgot')}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <View className="mt-4 gap-2">
            <TextField
              label={t('changePassword.new')}
              value={next}
              onChangeText={(value) => {
                setNext(value);
                setNextError(null);
                setSaved(false);
              }}
              secure
              toggle={toggle}
              revealed={revealed}
              onRevealedChange={setRevealed}
              autoComplete="new-password"
              textContentType="newPassword"
              maxLength={1024}
              error={nextError}
              ref={newField}
              returnKeyType="done"
              onSubmitEditing={() => void save()}
              testID="changePassword.new"
            />
            <View className="gap-1" testID="changePassword.rules">
              {minimum.rule ? (
                <Text variant="body-sm" muted testID="changePassword.ruleLength">
                  {minimum.rule}
                </Text>
              ) : null}
              <Text variant="body-sm" muted>
                {t('auth.newPassword.ruleBreached')}
              </Text>
            </View>
          </View>

          <View className="mt-4 min-h-11 flex-row items-center gap-3">
            <Switch
              value={signOutOthers}
              onValueChange={setSignOutOthers}
              accessibilityLabel={t('changePassword.signOutOthers')}
              testID="changePassword.signOutOthers"
            />
            <Text variant="body-sm" className="flex-1 font-title">
              {t('changePassword.signOutOthers')}
            </Text>
          </View>

          <View className="flex-1" />
          {saved ? (
            <Text
              accessibilityRole="text"
              accessibilityLiveRegion="polite"
              className="mb-2.5 rounded border border-border p-3 font-title text-success"
              testID="changePassword.saved"
            >
              {t('changePassword.saved')}
            </Text>
          ) : null}
          {failure ? (
            <View className="mb-2.5">
              {countdown && wait.waiting ? (
                <WaitBox
                  message={failure}
                  secondsLeft={wait.secondsLeft}
                  testID="changePassword.wait"
                />
              ) : (
                <ErrorText testID="changePassword.error">{failure}</ErrorText>
              )}
            </View>
          ) : null}
          <Button
            label={saved ? t('changePassword.savedButton') : t('changePassword.save')}
            testID="changePassword.save"
            disabled={busy || wait.waiting}
            onPress={() => void save()}
          />
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
