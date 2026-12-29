import { Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import type { ComponentProps, ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { useHaptic } from '@/lib/haptics';
import { useMenuStore } from '@/stores/menu';

type IconName = ComponentProps<typeof Feather>['name'];

/**
 * The parts a module uses to put its entries into the D3 menu. The frame (drawer, scrim, focus
 * order, how it closes) is `MenuDrawer`; what is listed belongs to the module that owns each
 * destination, which adds a section or a row here when its screen exists.
 */
export const MenuSection = ({ label, children }: { label: string; children: ReactNode }) => (
  <View accessibilityRole="menu" accessibilityLabel={label}>
    <Text variant="label" accessibilityRole="header" className="px-5 pb-1 pt-3 text-fg-3">
      {label}
    </Text>
    {children}
  </View>
);

export interface MenuRowProps {
  label: string;
  icon: IconName;
  /** Short note at the end of the row, for example a count. Read out after the label. */
  meta?: string;
  onPress: () => void;
  testID: string;
}

/** One destination: 44 points high, the whole row is the target. Pressing it closes the menu. */
export const MenuRow = ({ label, icon, meta, onPress, testID }: MenuRowProps) => {
  const fg = useThemeColor('fg');
  const tap = useHaptic('selection');
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={meta ? `${label}, ${meta}` : label}
      testID={testID}
      onPress={() => {
        tap();
        // The drawer is a window above the navigator: it is closed here, before the row goes
        // anywhere, so no module has to remember to and no screen opens underneath it.
        useMenuStore.getState().hide();
        onPress();
      }}
      className="min-h-touch flex-row items-center gap-3.5 px-5 active:bg-sunken"
    >
      <Feather name={icon} size={20} color={fg} />
      <Text className="flex-1 font-title">{label}</Text>
      {/* fg-2, not fg-3: it stays readable on the pressed row's sunken fill (P-1190). */}
      {meta ? (
        <Text variant="caption" className="font-title text-fg-2">
          {meta}
        </Text>
      ) : null}
    </Pressable>
  );
};
