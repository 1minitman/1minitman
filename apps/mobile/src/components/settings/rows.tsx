import { Text } from '@1minitman/ui-native';
import type { ReactNode } from 'react';
import { Pressable, Switch, View } from 'react-native';

// D17's rows (P-0713), shared with LG6 (P-1439).

export const Section = ({ label, children }: { label: string; children: ReactNode }) => (
  <View>
    <Text variant="label" className="mb-2 mt-4.5 text-fg-2">
      {label}
    </Text>
    <View className="overflow-hidden rounded border border-border">{children}</View>
  </View>
);

/** A row with a value; it opens its screen only when one is built (`onPress`). */
export const Row = ({
  label,
  value,
  onPress,
  testID,
}: {
  label: string;
  value: string;
  onPress: (() => void) | null;
  testID: string;
}) => {
  const body = (
    <>
      <Text className="flex-1 font-title">{label}</Text>
      <Text variant="body-sm" className="max-w-[55%] text-fg-2" numberOfLines={1}>
        {value}
      </Text>
      {onPress ? (
        <Text className="text-fg-3" accessibilityElementsHidden>
          ›
        </Text>
      ) : null}
    </>
  );
  const style = 'min-h-13 flex-row items-center gap-3 border-b border-border px-3.5 py-1.5';
  return onPress ? (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`${label}: ${value}`}
      onPress={onPress}
      className={style}
      testID={testID}
    >
      {body}
    </Pressable>
  ) : (
    <View accessible accessibilityLabel={`${label}: ${value}`} className={style} testID={testID}>
      {body}
    </View>
  );
};

export const SwitchRow = ({
  label,
  hint,
  value,
  onChange,
  disabled = false,
  testID,
}: {
  label: string;
  hint: string;
  value: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  testID: string;
}) => (
  <View className="min-h-13 flex-row items-center gap-3 border-b border-border px-3.5 py-1.5">
    <View className="flex-1">
      <Text className="font-title">{label}</Text>
      <Text variant="caption" muted>
        {hint}
      </Text>
    </View>
    <Switch
      value={value}
      onValueChange={onChange}
      disabled={disabled}
      accessibilityLabel={label}
      testID={testID}
    />
  </View>
);
