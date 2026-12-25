import { Button } from '@1minitman/ui-native';
import { View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { messageOr, useTranslate } from '@/lib/i18n';

/**
 * A billing read that failed (P-1011, M18): the reason and Retry, as the hub (BL1) shows it. A
 * billing screen never answers a failed read with its reassuring empty state ("Your payments are
 * up to date", "Nothing is changing with your plan"): the member could not know it was not true.
 */
export const BillingReadError = ({
  error,
  onRetry,
  testID,
}: {
  error: unknown;
  onRetry: () => void;
  testID: string;
}) => {
  const t = useTranslate();
  return (
    <View className="gap-2" testID={testID}>
      <ErrorText testID={`${testID}.message`}>
        {messageOr(t, messageKeyFor(toAppError(error)), 'error.internal')}
      </ErrorText>
      <Button
        label={t('common.retry')}
        variant="secondary"
        testID={`${testID}.retry`}
        onPress={onRetry}
      />
    </View>
  );
};
