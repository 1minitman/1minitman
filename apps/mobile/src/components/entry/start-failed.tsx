import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import { useEffect } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { messageKeyFor, type AppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { messageOr, useTranslate } from '@/lib/i18n';
import { reportError } from '@/lib/sentry';

export interface StartFailedProps {
  error: AppError;
  onRetry: () => void;
}

/**
 * Start-up failed for a reason other than the connection. The generic error state of
 * 1MM-STD-13 section 6: the message for the code, the reference (selectable, so it can be
 * copied to support) and "Try again". The error is reported once.
 */
export const StartFailed = ({ error, onRetry }: StartFailedProps) => {
  const t = useTranslate();
  const fg = useThemeColor('fg');
  const tap = useHaptic('selection');

  useEffect(() => {
    reportError(error);
  }, [error]);

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="splash.failed">
      <View className="flex-1 items-center justify-center gap-6">
        <View accessible accessibilityRole="image" accessibilityLabel={t('brand.name')}>
          <PairMark height={48} color={fg} />
        </View>
        <View className="max-w-[320px] gap-2">
          <Text accessibilityRole="alert" className="text-center" testID="splash.failed.message">
            {fillMessage(messageOr(t, messageKeyFor(error), 'error.internal'), {
              request_id: error.requestId ?? '–',
            })}
          </Text>
          {error.requestId === null ? null : (
            <Text
              variant="caption"
              selectable
              className="text-center text-fg-3"
              testID="splash.failed.reference"
            >
              {error.requestId}
            </Text>
          )}
        </View>
      </View>
      <Button
        label={t('common.retry')}
        testID="splash.failed.retry"
        onPress={() => {
          tap();
          onRetry();
        }}
      />
    </SafeAreaView>
  );
};
