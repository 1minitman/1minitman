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
import { nameRefusal } from '@/lib/sign-up/rules';
import { errorMessage, SignUpFrame } from './parts';

/**
 * E3 · Your name (MOD-03-MOB-03), onboarding step 3. States: ready, blocked name. Continue →
 * `PATCH /v1/me/onboarding` (`step: name`) → the step the API answers (E5 on the e-mail path).
 * The reserved-name and other name rules are the server's (rule 24); the client checks only
 * that a first name was given (1MM-STD-21 §6 rule 6: names accept any script).
 */
export const NameScreen = () => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const muted = useThemeColor('fg-2');
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const [firstError, setFirstError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const firstLabel = t('auth.signUp.name.first');

  const submit = async () => {
    tap();
    const firstName = first.trim();
    if (!firstName) {
      setFirstError(fillMessage(t('error.field.required'), { label: firstLabel }));
      return;
    }
    setSaving(true);
    setFirstError(null);
    setFormError(null);
    try {
      const step = await saveStep({
        step: 'name',
        first_name: firstName,
        last_name: last.trim() || null,
      });
      router.replace(routeForStep(step));
    } catch (thrown) {
      const failure = toAppError(thrown);
      const refusal = nameRefusal(failure);
      if (refusal === 'reserved') setFirstError(t('auth.signUp.name.reserved'));
      else if (refusal === 'letters') setFirstError(t('auth.signUp.name.letters'));
      else setFormError(errorMessage(t, failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SignUpFrame
      step={3}
      title={t('auth.signUp.name.title')}
      body={t('auth.signUp.name.body')}
      testID="signUpName"
      footer={
        <>
          {formError ? (
            <Text
              variant="body-sm"
              accessibilityRole="alert"
              className="text-error"
              testID="signUpName.error"
            >
              {formError}
            </Text>
          ) : null}
          <Button
            label={t('auth.signUp.continue')}
            disabled={saving}
            onPress={() => void submit()}
            testID="signUpName.continue"
          />
        </>
      }
    >
      <View className="gap-4">
        <TextField
          label={firstLabel}
          hint={fillMessage(t('auth.signUp.name.hint'), {
            first: first.trim() || t('auth.signUp.name.hintFallback'),
          })}
          error={firstError}
          value={first}
          onChangeText={(next) => {
            setFirst(next);
            if (firstError) setFirstError(null);
          }}
          autoComplete="given-name"
          textContentType="givenName"
          autoCapitalize="words"
          nativeID="first-name"
          testID="signUpName.first"
        />
        <TextField
          label={t('auth.signUp.name.last')}
          value={last}
          onChangeText={setLast}
          autoComplete="family-name"
          textContentType="familyName"
          autoCapitalize="words"
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          nativeID="last-name"
          testID="signUpName.last"
        />
        <View className="flex-row items-center gap-2">
          <Feather name="lock" size={size.icon - 8} color={muted} />
          <Text variant="body-sm" muted className="flex-1">
            {t('auth.signUp.name.private')}
          </Text>
        </View>
      </View>
    </SignUpFrame>
  );
};
