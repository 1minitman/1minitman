import type { MessageKey } from '@1minitman/i18n';
import { fontSizes, size } from '@1minitman/tokens';
import { PairMark, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { Redirect, Tabs, useRouter } from 'expo-router';
import type { ComponentProps } from 'react';
import { Text, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MenuDrawer } from '@/components/menu/menu-drawer';
import { MenuRow, MenuSection } from '@/components/menu/menu-parts';
import { badgeText, chatsCount, useUnread } from '@/lib/badges';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useLocationOffCheck } from '@/lib/permissions/location-off-check';
import { RealtimeProvider } from '@/lib/realtime/realtime';
import { useTranslate } from '@/lib/i18n';
import { FONT } from '@/providers/fonts';
import { useFlag, type ShellFlags } from '@/stores/flags';
import { useSessionStore } from '@/stores/session';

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
/** Text grows to twice its size and no further, as everywhere in the app (brand guide). */
const MAX_TEXT_SCALE = 2;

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
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const select = useHaptic('selection');
  const groupsEnabled = useFlag('groups.enabled');
  const member = useSessionStore((state) => state.member);
  // The bar grows by what the label grows when the member has asked the phone for larger text,
  // so the label is never cut off at the bottom.
  const textScale = Math.min(Math.max(useWindowDimensions().fontScale, 1), MAX_TEXT_SCALE);
  const labelGrowth = (textScale - 1) * LABEL_LINE;
  const fg = useThemeColor('fg');
  const fg3 = useThemeColor('fg-3');
  const bg = useThemeColor('bg');
  const border = useThemeColor('border');

  const shown = (tab: TabSpec) => tab.flag !== 'groups.enabled' || groupsEnabled;
  // The tab badges (P-0945): Likes and Chats only (Groups has no count yet, GAP-MOD00-98).
  const unread = useUnread();
  // P-1192: OB3 when location goes off while the member is away from the app.
  useLocationOffCheck();
  const countOf = (tab: TabSpec) =>
    tab.name === 'likes' ? (unread?.likes ?? 0) : tab.name === 'chats' ? chatsCount(unread) : 0;
  // Every tab names itself, with its count when it has one (P-1403): `tabBarLabel` is a
  // function, so without this label iOS builds one from the button's children (empty icon, empty
  // badge slot, then the name) and VoiceOver reads ", , Groups". The native a11y lint's
  // `tab-screen-label` rule keeps the option on every tab screen.
  const labelOf = (tab: TabSpec) => {
    const text = badgeText(countOf(tab));
    return text ? fillMessage(t('tabs.unread'), { tab: t(tab.label), count: text }) : t(tab.label);
  };

  // A suspended or banned member has H6 only (MOD-05-MOB-01, P-0715): never the tabs.
  if (member?.status === 'suspended' || member?.status === 'banned') {
    return <Redirect href="/suspended" />;
  }
  // A deletion set while signed in (or read again) has AS5 only (P-1433, rule 17).
  if (member?.status === 'deletion_pending') return <Redirect href="/deletion-pending" />;

  // The member socket (P-0810) lives with the signed-in tabs: the screens pushed over them keep it.
  return (
    <RealtimeProvider>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarActiveTintColor: fg,
          tabBarInactiveTintColor: fg3,
          tabBarStyle: {
            backgroundColor: bg,
            borderTopColor: border,
            height: size['tabbar-height'] + labelGrowth + insets.bottom,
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
              tabBarBadge: badgeText(countOf(tab)),
              tabBarAccessibilityLabel: labelOf(tab),
              // `href: null` takes the tab out of the bar, and a hidden tab that is open is
              // replaced by the first one shown. Both are expo-router's doing (read at 58.0.34,
              // where the option becomes `hidden`): look again when the router is upgraded.
              ...(shown(tab) ? {} : { href: null }),
              tabBarButtonTestID: tab.testID,
              tabBarLabel: ({ focused, color, children }) => (
                <Text
                  numberOfLines={1}
                  maxFontSizeMultiplier={MAX_TEXT_SCALE}
                  // A label that is wider than its tab is drawn smaller in place of being cut
                  // short: "My…" tells nobody where they are. Seen at the largest text sizes on
                  // a phone. The floor is the size the design draws it at, whatever the phone's
                  // setting: at the ordinary size a label does not shrink at all.
                  adjustsFontSizeToFit
                  minimumFontScale={1 / textScale}
                  style={{
                    color,
                    fontFamily: focused ? FONT.display : FONT.caption,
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
      <MenuDrawer>
        {/* H1 (P-0718). Other destinations join as their screens are built. */}
        <MenuSection label={t('menu.support')}>
          <MenuRow
            label={t('help.title')}
            icon="help-circle"
            onPress={() => router.push('/help')}
            testID="menu.help"
          />
        </MenuSection>
      </MenuDrawer>
    </RealtimeProvider>
  );
}
