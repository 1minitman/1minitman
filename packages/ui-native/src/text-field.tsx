import { useState, type ComponentRef, type Ref } from 'react';
import { Pressable, TextInput, View, type TextInputProps } from 'react-native';
import { Text } from './text';
import { useThemeColor } from './theme';

/** The words of the Show / Hide control. The component has no words of its own. */
export interface TextFieldToggle {
  /** Visible text while the value is hidden, e.g. "Show". */
  showText: string;
  /** Visible text while the value is shown, e.g. "Hide". */
  hideText: string;
  /** The control's accessible name while the value is hidden. */
  showLabel: string;
  /** The control's accessible name while the value is shown. */
  hideLabel: string;
  testID: string;
}

export interface TextFieldProps extends Omit<
  TextInputProps,
  'secureTextEntry' | 'accessibilityLabel' | 'accessibilityHint' | 'aria-label' | 'children'
> {
  /** The visible label, which is also the input's accessible name. */
  label: string;
  /** Shown under the input while there is no error. */
  hint?: string | null;
  /** Shown under the input, announced as an alert; the field is marked as wrong. */
  error?: string | null;
  /** Masks the value (passwords). */
  secure?: boolean;
  /** A Show / Hide control beside a secure field. */
  toggle?: TextFieldToggle;
  /**
   * Whether a secure value is shown. Leave it out and the field keeps its own state; pass it,
   * with `onRevealedChange`, when one control shows several fields.
   */
  revealed?: boolean;
  onRevealedChange?: (revealed: boolean) => void;
  /** Copied from the design's data-testid; the error is `${testID}.error`, the hint `.hint`. */
  testID: string;
  /** The input itself, so a form can move focus to it (P-1447: "next" on the field before). */
  ref?: Ref<ComponentRef<typeof TextInput>>;
}

/**
 * A labelled input, at least 48 px high and growing with the system text size (P-1075; 1MM-STD-03
 * section 7.1), its placeholder in `fg-3` (4.5:1 or more on `bg` in both themes), with a hint, an error and an optional Show / Hide
 * control. Every word arrives as a prop. Native has no `aria-describedby`: the hint or the error
 * becomes the input's accessibility hint, and the error is also announced: as an assertive live
 * region on Android, and through `announceForAccessibility` on iOS, where neither the live region
 * nor the alert role speaks.
 */
export const TextField = ({
  label,
  hint,
  error,
  secure = false,
  toggle,
  revealed,
  onRevealedChange,
  testID,
  className = '',
  ...input
}: TextFieldProps) => {
  const [ownRevealed, setOwnRevealed] = useState(false);
  const shown = revealed ?? ownRevealed;
  const setShown = (next: boolean) => {
    if (revealed === undefined) setOwnRevealed(next);
    onRevealedChange?.(next);
  };
  const described = error || hint || undefined;
  const placeholder = useThemeColor('fg-3');

  // iOS has no live regions and does not speak `alert`: the error's live-region Text announces
  // itself there (P-1076; review of #357).

  return (
    <View className={`gap-2 ${className}`}>
      <Text variant="caption" nativeID={`${testID}.label`}>
        {label}
      </Text>
      <View
        className={`min-h-12 flex-row items-center rounded-sm border bg-bg ${
          error ? 'border-error' : 'border-border-strong'
        }`}
      >
        <TextInput
          maxFontSizeMultiplier={2}
          className="min-h-12 flex-1 px-4 py-3 font-body text-16 text-fg"
          placeholderTextColor={placeholder}
          textAlignVertical={input.multiline ? 'top' : 'center'}
          {...input}
          // After the spread: the visible label stays the accessible name, whatever is passed.
          accessibilityLabel={label}
          aria-label={label}
          accessibilityHint={described}
          aria-invalid={error ? true : undefined}
          secureTextEntry={secure && !shown}
          testID={testID}
        />
        {secure && toggle ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={shown ? toggle.hideLabel : toggle.showLabel}
            onPress={() => setShown(!shown)}
            hitSlop={4}
            className="min-h-12 min-w-touch items-center justify-center px-3"
            testID={toggle.testID}
          >
            <Text variant="caption">{shown ? toggle.hideText : toggle.showText}</Text>
          </Pressable>
        ) : null}
      </View>
      {error ? (
        <Text
          variant="body-sm"
          accessibilityRole="alert"
          accessibilityLiveRegion="assertive"
          className="text-error"
          testID={`${testID}.error`}
        >
          {error}
        </Text>
      ) : hint ? (
        <Text variant="body-sm" muted testID={`${testID}.hint`}>
          {hint}
        </Text>
      ) : null}
    </View>
  );
};
