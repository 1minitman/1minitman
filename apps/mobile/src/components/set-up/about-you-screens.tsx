import { useTranslate } from '@/lib/i18n';
import type { Gender, Intention, Interest } from '@/lib/sign-up/setup-calls';
import { useSetUpStore } from '@/stores/set-up';
import { ChoiceStepScreen } from './choice-step-screen';

/** C2 · I am (M-C2 board), onboarding step 6: man or woman. */
export const GenderScreen = () => {
  const t = useTranslate();
  const value = useSetUpStore((state) => state.gender);
  const setGender = useSetUpStore((state) => state.setGender);
  return (
    <ChoiceStepScreen<Gender>
      step={6}
      title={t('auth.setUp.gender.title')}
      body={t('auth.setUp.gender.body')}
      legend={t('auth.setUp.gender.title')}
      choices={[
        { value: 'man', label: t('auth.setUp.gender.man'), testID: 'gender.man' },
        { value: 'woman', label: t('auth.setUp.gender.woman'), testID: 'gender.woman' },
      ]}
      value={value}
      onChange={setGender}
      request={(gender) => ({ step: 'gender', gender })}
      testID="gender"
    />
  );
};

/** C3 · Interested in (M-C3 board), onboarding step 7: men, women or both. */
export const InterestScreen = () => {
  const t = useTranslate();
  const value = useSetUpStore((state) => state.interest);
  const setInterest = useSetUpStore((state) => state.setInterest);
  return (
    <ChoiceStepScreen<Interest>
      step={7}
      title={t('auth.setUp.interest.title')}
      body={t('auth.setUp.interest.body')}
      legend={t('auth.setUp.interest.title')}
      choices={[
        { value: 'men', label: t('auth.setUp.interest.men'), testID: 'interestedIn.men' },
        { value: 'women', label: t('auth.setUp.interest.women'), testID: 'interestedIn.women' },
        { value: 'both', label: t('auth.setUp.interest.both'), testID: 'interestedIn.both' },
      ]}
      value={value}
      onChange={setInterest}
      request={(interested_in) => ({ step: 'interested_in', interested_in })}
      testID="interestedIn"
    />
  );
};

const INTENTIONS = [
  'long_term',
  'long_open_short',
  'short_term',
  'friends',
  'figuring_out',
] as const satisfies readonly Intention[];

/**
 * C4 · What are you here for? (M-C4 board), onboarding step 8. Saving it creates the profile
 * (GAP-MOD03-53); a first name that cannot be a nickname is refused on `nickname`, and the error
 * module's message names it.
 */
export const IntentionScreen = () => {
  const t = useTranslate();
  const value = useSetUpStore((state) => state.intention);
  const setIntention = useSetUpStore((state) => state.setIntention);
  return (
    <ChoiceStepScreen<Intention>
      step={8}
      title={t('auth.setUp.intention.title')}
      body={t('auth.setUp.intention.body')}
      legend={t('auth.setUp.intention.title')}
      choices={INTENTIONS.map((intention) => ({
        value: intention,
        label: t(`auth.setUp.intention.${intention}`),
        hint: t(`auth.setUp.intention.${intention}.hint`),
        testID: `intention.${intention}`,
      }))}
      value={value}
      onChange={setIntention}
      request={(intention) => ({ step: 'intention', intention })}
      testID="intention"
    />
  );
};
