import { useRef, type ComponentRef } from 'react';
import { Pressable, TextInput, View } from 'react-native';
import { Text } from './text';

export interface OtpInputProps {
  /** The digits typed so far. */
  value: string;
  /** Called with digits only, never longer than `length`. */
  onChangeText: (digits: string) => void;
  /** The code's length; 6 by default. */
  length?: number;
  /** The input's accessible name, e.g. "6-digit code from your email". */
  accessibilityLabel: string;
  /** Marks every box as wrong (the message itself is shown by the screen). */
  error?: boolean;
  editable?: boolean;
  autoFocus?: boolean;
  /** Copied from the design's data-testid; it names the input, the boxes are `${testID}.box.n`. */
  testID: string;
}

/** Keeps the digits of whatever arrived (typing, paste, auto-fill), up to `length`. */
export const otpDigits = (text: string, length: number): string =>
  text.replace(/\D/g, '').slice(0, length);

/**
 * A one-time code as boxes over one hidden input, so a pasted or auto-filled code lands whole
 * (iOS `oneTimeCode`, Android `one-time-code`). The boxes are drawing only and are hidden from
 * screen readers; the input carries the name. No words of its own.
 */
export const OtpInput = ({
  value,
  onChangeText,
  length = 6,
  accessibilityLabel,
  error = false,
  editable = true,
  autoFocus = false,
  testID,
}: OtpInputProps) => {
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const boxes = Array.from({ length }, (_unused, index) => index);

  return (
    <Pressable
      accessible={false}
      onPress={() => input.current?.focus()}
      className={`relative flex-row gap-2 ${editable ? '' : 'opacity-50'}`}
    >
      {boxes.map((index) => {
        const digit = value[index] ?? '';
        const current = editable && index === Math.min(value.length, length - 1);
        return (
          <View
            key={index}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className={`min-h-12 min-w-touch flex-1 items-center justify-center rounded-sm border ${
              error ? 'border-error' : current ? 'border-fg' : 'border-border-strong'
            }`}
            testID={`${testID}.box.${index}`}
          >
            <Text variant="h3">{digit}</Text>
          </View>
        );
      })}
      <TextInput
        ref={input}
        value={value}
        onChangeText={(text) => onChangeText(otpDigits(text, length))}
        accessibilityLabel={accessibilityLabel}
        aria-invalid={error ? true : undefined}
        keyboardType="number-pad"
        inputMode="numeric"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        // No maxLength: a pasted "Your code is 123456" would be cut before its digits.
        editable={editable}
        autoFocus={autoFocus}
        caretHidden
        className="absolute inset-0 text-transparent opacity-[0.02]"
        testID={testID}
      />
    </Pressable>
  );
};
