import { Text } from '@1minitman/ui-native';
import { Pressable, View } from 'react-native';
import { clamp } from '@/lib/filters';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';

/**
 * A number set with − and + (D1·F and P3, P-0732 and P-0778): the label, the value as shown, and
 * buttons of `step` that stop at the bounds. Each button names what it changes.
 */
export const Stepper = ({
  label,
  value,
  shown,
  step,
  min,
  max,
  onChange,
  testID,
}: {
  label: string;
  value: number;
  /** The value as read, e.g. "25 km". */
  shown: string;
  step: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  testID: string;
}) => {
  const t = useTranslate();
  return (
    <View className="min-h-touch flex-row items-center gap-3">
      <Text className="flex-1">{label}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={fillMessage(t('filters.less'), { label })}
        disabled={value <= min}
        onPress={() => onChange(clamp(value - step, min, max))}
        className="h-11 w-11 items-center justify-center rounded border border-border"
        testID={`${testID}.less`}
      >
        <Text>−</Text>
      </Pressable>
      <Text
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityValue={{ text: shown }}
        className="min-w-16 text-center"
        testID={testID}
      >
        {shown}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={fillMessage(t('filters.more'), { label })}
        disabled={value >= max}
        onPress={() => onChange(clamp(value + step, min, max))}
        className="h-11 w-11 items-center justify-center rounded border border-border"
        testID={`${testID}.more`}
      >
        <Text>+</Text>
      </Pressable>
    </View>
  );
};
