import { Text } from '@1minitman/ui-native';
import { AlertBox } from '@/components/sign-up/parts';
import { useTranslate } from '@/lib/i18n';
import { formatCountdown } from '@/lib/sign-up/rules';

/**
 * The countdown a 423 pause or a 409 cooldown promises ("Try again after the countdown ends"),
 * drawn from the answer's `until` (P-1012, TRX-788, X3). `message` is the refusal's own text and
 * the only live region: the timer ticks silently, as on E2 and L1.
 */
export const WaitBox = ({
  message,
  secondsLeft,
  testID,
}: {
  message: string;
  secondsLeft: number;
  testID: string;
}) => {
  const t = useTranslate();
  return (
    <AlertBox message={message} testID={testID}>
      <Text
        variant="title"
        accessibilityLabel={`${t('auth.locked.timerLabel')} ${formatCountdown(secondsLeft)}`}
        testID={`${testID}.timer`}
      >
        {formatCountdown(secondsLeft)}
      </Text>
    </AlertBox>
  );
};
