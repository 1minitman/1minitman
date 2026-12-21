import { Button, Text } from '@1minitman/ui-native';
import { useEffect } from 'react';
import { View } from 'react-native';
import { useAnnounce } from '@/components/feedback';

/**
 * The shared Undo toast (P-0747; MOD-09 plan §7: `motion.duration.undo-toast`, the running time
 * being the API's `undo_until`). It says what happened, offers Undo until the deadline, and then
 * goes by itself (`onExpire`). The message is announced once; the Undo button stays a normal,
 * focusable control for the toast's whole life, so a screen-reader user can reach it.
 */
export const UndoToast = ({
  message,
  undoLabel,
  until,
  onUndo,
  onExpire,
  disabled = false,
  testID,
}: {
  message: string;
  undoLabel: string;
  /** ISO time the Undo ends (the API's `undo_until`). */
  until: string;
  onUndo: () => void;
  onExpire: () => void;
  disabled?: boolean;
  testID: string;
}) => {
  useAnnounce(message);
  useEffect(() => {
    const timer = setTimeout(onExpire, Math.max(0, Date.parse(until) - Date.now()));
    return () => clearTimeout(timer);
  }, [until, onExpire]);

  return (
    <View
      className="flex-row items-center gap-3 rounded bg-inverse-bg px-4 py-2"
      accessibilityLiveRegion="polite"
      testID={testID}
    >
      <Text className="flex-1 text-inverse-fg" testID={`${testID}.message`}>
        {message}
      </Text>
      <Button
        label={undoLabel}
        variant="secondary"
        onPress={onUndo}
        disabled={disabled}
        testID={`${testID}.undo`}
      />
    </View>
  );
};
