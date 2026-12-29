import Feather from '@expo/vector-icons/Feather';
import { useThemeColor } from '@1minitman/ui-native';
import { Pressable } from 'react-native';

/** P-1249: the least a composer tool's target is, either way (1MM-STD-03: 44 pt). */
export const TOOL_TARGET = 44;

/** P-1249: from this system text scale, Send joins the tool row while the keyboard is up. */
export const LARGE_TEXT_SCALE = 1.5;

/**
 * P-1249 (TRX-1023): one of the chat composer's tools (effect, voice note, photo) as an icon
 * button, for the single row the composer folds them into while the keyboard is up, so on a small
 * screen the thread keeps its room. It carries the full button's words as its label, and the
 * full button's test id.
 */
export const ComposerTool = ({
  icon,
  label,
  testID,
  disabled = false,
  onPress,
}: {
  icon: 'zap' | 'mic' | 'image' | 'send';
  label: string;
  testID: string;
  disabled?: boolean;
  onPress: () => void;
}) => {
  const fg = useThemeColor('fg');
  // fg-2, not fg-3: the icon must keep text contrast (packages/tokens/fg3-text.mjs).
  const fg2 = useThemeColor('fg-2');
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      className="items-center justify-center rounded"
      style={{ minWidth: TOOL_TARGET, minHeight: TOOL_TARGET }}
    >
      <Feather name={icon} size={22} color={disabled ? fg2 : fg} />
    </Pressable>
  );
};
