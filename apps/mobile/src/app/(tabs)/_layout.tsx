import type { MessageKey } from '@1minitman/i18n';
import { fontSizes, size } from '@1minitman/tokens';
import { PairMark, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { Tabs } from 'expo-router';
import type { ComponentProps } from 'react';
import { Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MenuDrawer } from '@/components/menu/menu-drawer';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { useFlag, type ShellFlags } from '@/stores/flags';

type IconName = ComponentProps<typeof Feather>['name'];

interface TabSpec {
  name: string;
  label: MessageKey;
  /** `pair` is the brand's Pair symbol, drawn for My Specs; the others are line icons. */
  icon: IconName | 'pair';
  testID: string;
  /** The public flag that hides the tab when it is off. */
  flag?: keyof ShellFlags;
}

// The five tabs, in the order the product defines: My Specs · Likes · Chats · Groups · Profile.
export const TABS: readonly TabSpec[] = [
  { name: 'specs', label: 'tabs.specs', icon: 'pair', testID: 'tabs.specs' },
  { name: 'likes', label: 'tabs.likes', icon: 'heart', testID: 'tabs.likes' },
  { name: 'chats', label: 'tabs.chats', icon: 'message-circle', testID: 'tabs.chats' },
  {
    name: 'groups',
    label: 'tabs.groups',
    icon: 'users',
    testID: 'tabs.groups',
    flag: 'groups.enabled',
  },
  { name: 'me', label: 'tabs.profile', icon: 'user', testID: 'tabs.profile' },
];

/** Space above the icons inside the bar (design board D1). */
const BAR_PADDING_TOP = 6;
/** Line height of a tab label (design board D1): 12 on 14. */
const LABEL_LINE = 14;

/**
 * The tab shell. Labels are in the member's language and change with it; changing tab gives the
 * `selection` haptic; a tab whose flag is off is not shown and cannot be reached. The D3 menu
 * drawer lives here, over every tab.
 *
 * Screen reader order: the screen's content, then the tabs from first to last. Each tab says
 * its name, that it is a tab, and whether it is the selected one.
 */
export default function TabsLayout() {
  const t = useTranslate();
  const insets = useSafeAreaInsets();
  const select = useHaptic('selection');
  const groupsEnabled = useFlag('groups.enabled');
  const fg = useThemeColor('fg');
  const fg3 = useThemeColor('fg-3');
  const bg = useThemeColor('bg');
  const border = useThemeColor('border');

  const shown = (tab: TabSpec) => tab.flag !== 'groups.enabled' || groupsEnabled;

  return (
    <>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarActiveTintColor: fg,
          tabBarInactiveTintColor: fg3,
          tabBarStyle: {
            backgroundColor: bg,
            borderTopColor: border,
            height: size['tabbar-height'] + insets.bottom,
            paddingTop: BAR_PADDING_TOP,
          },
        }}
        screenListeners={({ navigation }) => ({
          // Only a change of tab is a selection; pressing the tab you are on is not.
          tabPress: () => {
            if (!navigation.isFocused()) select();
          },
        })}
      >
        {TABS.map((tab) => (
          <Tabs.Screen
            key={tab.name}
            name={tab.name}
            options={{
              title: t(tab.label),
              // `href: null` takes the tab out of the bar and out of reach of a link.
              ...(shown(tab) ? {} : { href: null }),
              tabBarButtonTestID: tab.testID,
              tabBarLabel: ({ focused, color, children }) => (
                <Text
                  numberOfLines={1}
                  style={{
                    color,
                    fontFamily: focused ? 'Manrope_800ExtraBold' : 'Manrope_600SemiBold',
                    fontSize: fontSizes[0],
                    lineHeight: LABEL_LINE,
                  }}
                >
                  {children}
                </Text>
              ),
              tabBarIcon: ({ focused }) =>
                tab.icon === 'pair' ? (
                  <PairMark height={size.icon} color={focused ? fg : fg3} openStroke={7} />
                ) : (
                  <Feather name={tab.icon} size={size.icon} color={focused ? fg : fg3} />
                ),
            }}
          />
        ))}
      </Tabs>
      <MenuDrawer />
    </>
  );
}
