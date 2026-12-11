import type { MessageKey } from '@1minitman/i18n';
import { size } from '@1minitman/tokens';
import { Button, Text, TextField, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { routeForStep, saveStep } from '@/lib/sign-up/calls';
import {
  passwordRefusal,
  passwordStrength,
  type PasswordStrength,
} from '@/lib/sign-up/rules';
import { errorMessage, SignUpFrame } from './parts';

const STRENGTH: Record<PasswordStrength, { key: MessageKey; bars: number }> = {
  too_weak: { key: 'auth.signUp.password.strength.tooWeak', bars: 1 },
  weak: { key: 'auth.signUp.password.strength.weak', bars: 2 },
  good: { key: 'auth.signUp.password.strength.good', bars: 3 },
  strong: { key: 'auth.signUp.password.strength.strong', bars: 4 },
};

const Rule = ({ label, met, testID }: { label: string; met: boolean; testID: string }) => {
  const color = useThemeColor(met ? 'success' : 'fg-3');
  return (
    <View
      accessible
      accessibilityLabel={label}
      accessibilityState={{ checked: met }}
      className="flex-row items-center gap-2"
      testID={testID}
    >
      <Feather name={met ? 'check-circle' : 'circle'} size={size.icon - 8} color={color} />
      <Text variant="body-sm" muted>
        {label}
      </Text>
    </View>
  );
};

/**
 * E5 · Create a password (MOD-03-MOB-03), onboarding step 4, e-mail path only. States: strength
 * meter, mismatch inline, show / hide, paste allowed. Create account → `PATCH /v1/me/onboarding`
 * (`step: password`) → the step the API answers (C1). The meter and the rules are hints; the
 * server checks the minimum and the breached list (plan rule 5).
 */
export const PasswordScreen = () => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [shown, setShown] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const label = t('auth.signUp.password.label');

  // The minimum length, `auth.password_min_length`, comes from `GET /v1/config`, which the app
  // does not read yet (MOD-02-MOB-01). Unknown, it is skipped: the length rule is not drawn, the
  // meter ignores it and the API answers `too_short` (1MM-STD-21 §1 rule 4).
  const strength = passwordStrength(password, null);
  const [tried, setTried] = useState(false);
  const mismatch = (confirm !== '' || tried) && confirm !== password;

  const submit = async () => {
    tap();
    if (password === '') {
      setPasswordError(fillMessage(t('error.field.required'), { label }));
      return;
    }
    if (confirm !== password) {
      setTried(true);
      return;
    }
    setSaving(true);
    setPasswordError(null);
    setFormError(null);
    try {
      const step = await saveStep({ step: 'password', password });
      router.replace(routeForStep(step));
    } catch (thrown) {
      const failure = toAppError(thrown);
      const refusal = passwordRefusal(failure);
      if (refusal === 'breached') setPasswordError(t('error.field.breached'));
      // The minimum is not known here, so the generic validation wording is shown.
      else if (refusal === 'too_short') setPasswordError(t('error.validation'));
      else setFormError(errorMessage(t, failure));
    } finally {
      setSaving(false);
    }
  };

  const toggle = {
    showText: t('auth.signIn.show'),
    hideText: t('auth.signIn.hide'),
    showLabel: t('auth.signUp.password.showAll'),
    hideLabel: t('auth.signUp.password.hideAll'),
    testID: 'signUpPassword.toggle',
  };

  return (
    <SignUpFrame
      step={4}
      title={t('auth.signUp.password.title')}
      body={t('auth.signUp.password.body')}
      testID="signUpPassword"
      footer={
        <>
          {formError ? (
            <Text
              variant="body-sm"
              accessibilityRole="alert"
              className="text-error"
              testID="signUpPassword.error"
            >
              {formError}
            </Text>
          ) : null}
          <Button
            label={t('auth.signUp.password.submit')}
            disabled={saving}
            onPress={() => void submit()}
            testID="signUpPassword.continue"
          />
          <Text variant="caption" muted className="text-center">
            {t('auth.signUp.password.footnote')}
          </Text>
        </>
      }
    >
      <View className="gap-4">
        <TextField
          label={label}
          error={passwordError}
          value={password}
          onChangeText={(next) => {
            setPassword(next);
            if (passwordError) setPasswordError(null);
          }}
          secure
          toggle={toggle}
          revealed={shown}
          onRevealedChange={setShown}
          autoComplete="new-password"
          textContentType="newPassword"
          autoCapitalize="none"
          autoCorrect={false}
          nativeID="su-password"
          testID="signUpPassword.input"
        />
        {strength ? (
          <View className="gap-2" testID="signUpPassword.strength">
            <View className="flex-row gap-1">
              {[1, 2, 3, 4].map((bar) => (
                <View
                  key={bar}
                  className={`h-1 flex-1 rounded-full ${
                    bar <= STRENGTH[strength].bars ? 'bg-fg' : 'bg-sunken'
                  }`}
                />
              ))}
            </View>
            <Text variant="label" muted accessibilityLiveRegion="polite">
              {t(STRENGTH[strength].key)}
            </Text>
          </View>
        ) : null}
        <View className="gap-2">
          <Rule
            label={t('auth.newPassword.ruleBreached')}
            met={false}
            testID="signUpPassword.ruleBreached"
          />
        </View>
        <TextField
          label={t('auth.signUp.password.confirm')}
          error={mismatch ? t('auth.newPassword.mismatch') : null}
          value={confirm}
          onChangeText={setConfirm}
          secure
          revealed={shown}
          autoComplete="new-password"
          textContentType="newPassword"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          nativeID="su-confirm"
          testID="signUpPassword.confirm"
        />
      </View>
    </SignUpFrame>
  );
};
