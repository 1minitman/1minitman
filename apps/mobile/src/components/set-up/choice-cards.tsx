import { Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { Pressable, View } from 'react-native';

export interface Choice<T extends string> {
  value: T;
  label: string;
  /** A second line (C4's intentions). */
  hint?: string;
  testID: string;
}

/**
 * The option cards of C2–C4 (M-C2, M-C3, M-C4 boards): one choice of a group, each a radio with
 * its label as the accessible name. 64 points high, 4 point radius; the chosen card has a 2
 * point border and a filled check, the others a 1 point strong border and an empty circle.
 */
export const ChoiceCards = <T extends string>({
  legend,
  choices,
  value,
  onChange,
  testID,
}: {
  legend: string;
  choices: readonly Choice<T>[];
  value: T | null;
  onChange: (value: T) => void;
  testID: string;
}) => {
  const inverse = useThemeColor('bg');
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={legend}
      className="gap-3"
      testID={testID}
    >
      {choices.map((choice) => {
        const chosen = choice.value === value;
        return (
          <Pressable
            key={choice.value}
            accessibilityRole="radio"
            accessibilityLabel={choice.hint ? `${choice.label}, ${choice.hint}` : choice.label}
            accessibilityState={{ checked: chosen }}
            onPress={() => onChange(choice.value)}
            className={`min-h-16 flex-row items-center gap-3 rounded-sm px-4 py-2 ${
              chosen ? 'border-2 border-fg' : 'border border-border-strong'
            }`}
            testID={choice.testID}
          >
            <View className="flex-1">
              <Text variant="title">{choice.label}</Text>
              {choice.hint ? (
                <Text variant="body-sm" muted>
                  {choice.hint}
                </Text>
              ) : null}
            </View>
            <View
              className={`h-6 w-6 items-center justify-center rounded-full ${
                chosen ? 'bg-fg' : 'border-2 border-border-strong'
              }`}
            >
              {chosen ? <Feather name="check" size={14} color={inverse} /> : null}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
};
