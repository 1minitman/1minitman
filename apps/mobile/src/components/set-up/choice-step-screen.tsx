import { Button } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { ErrorText, errorMessage, SignUpFrame } from '@/components/sign-up/parts';
import { toAppError } from '@/lib/errors';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { realSetUpRoute, routeForStep } from '@/lib/sign-up/calls';
import { saveSetUpStep, type SetUpStep } from '@/lib/sign-up/setup-calls';
import { ChoiceCards, type Choice } from './choice-cards';

export interface ChoiceStepProps<T extends string> {
  /** The onboarding step this screen is (C2 6, C3 7, C4 8). */
  step: number;
  title: string;
  body: string;
  legend: string;
  choices: readonly Choice<T>[];
  /** The draft's value: kept when the member goes back and forth. */
  value: T | null;
  onChange: (value: T) => void;
  /** The request body for the chosen value. */
  request: (value: T) => SetUpStep;
  testID: string;
}

/**
 * C2–C4 (MOD-03-MOB-05): one choice of a group under "ABOUT YOU", then Continue →
 * `PATCH /v1/me/onboarding` → the step the API answers. Continue waits for a choice; a refusal
 * the boards draw no state for shows the error module's message above it.
 */
export const ChoiceStepScreen = <T extends string>({
  step,
  title,
  body,
  legend,
  choices,
  value,
  onChange,
  request,
  testID,
}: ChoiceStepProps<T>) => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async () => {
    if (value === null) return;
    tap();
    setSaving(true);
    setFormError(null);
    try {
      const next = await saveSetUpStep(request(value));
      router.push(routeForStep(next));
    } catch (thrown) {
      const failure = toAppError(thrown);
      // 409 `illegal_state`: the app's idea of the step is stale; go to where set-up really
      // stands (P-1011, M2). If even that read fails, the error stays on this screen.
      if (failure.reason === 'illegal_state') {
        try {
          router.replace(await realSetUpRoute());
          return;
        } catch {
          // Shown below.
        }
      }
      setFormError(errorMessage(t, failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SignUpFrame
      step={step}
      overline={t('auth.setUp.overline.aboutYou')}
      title={title}
      body={body}
      testID={testID}
      footer={
        <>
          {formError ? <ErrorText testID={`${testID}.error`}>{formError}</ErrorText> : null}
          <Button
            label={t('auth.signUp.continue')}
            disabled={value === null || saving}
            onPress={() => void submit()}
            testID={`${testID}.continue`}
          />
        </>
      }
    >
      <ChoiceCards
        legend={legend}
        choices={choices}
        value={value}
        onChange={(next) => {
          onChange(next);
          if (formError) setFormError(null);
        }}
        testID={`${testID}.choices`}
      />
    </SignUpFrame>
  );
};
