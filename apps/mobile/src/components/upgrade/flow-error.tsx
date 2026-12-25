import { Button } from '@1minitman/ui-native';
import { View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import type { AppError } from '@/lib/errors';
import { messageKeyFor } from '@/lib/errors';
import { messageOr, useTranslate } from '@/lib/i18n';

/**
 * P-1013 (TRX-789) M20: a flow step whose steps could not be read (`GET /v1/upgrade` or the
 * entitlements refused: 403, 409, 503) says why, with Retry, instead of Continue silently going
 * back.
 */
export const FlowError = ({ failed, retry }: { failed: AppError | null; retry: () => void }) => {
  const t = useTranslate();
  if (!failed) return null;
  return (
    <View className="gap-2">
      <ErrorText testID="upgrade.flow.error">
        {messageOr(t, messageKeyFor(failed), 'error.internal')}
      </ErrorText>
      <Button
        label={t('common.retry')}
        variant="secondary"
        testID="upgrade.flow.retry"
        onPress={retry}
      />
    </View>
  );
};
