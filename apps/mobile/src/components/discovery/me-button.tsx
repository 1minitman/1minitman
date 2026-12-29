import Feather from '@expo/vector-icons/Feather';
import { Text, useThemeColor } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { Pressable, View } from 'react-native';
import { RING_COLOUR, TierAvatar } from '@/components/profile/tier-avatar';
import { useTranslate } from '@/lib/i18n';
import { mainPhoto, tierOf } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, SETTINGS_KEY, settingsCalls } from '@/lib/settings';

/** The header photo's size: small, inside the 44 px target with its ring. */
const SIZE = 32;

/**
 * D1's header (P-1191, TRX-965; MOD-07 plan §3, D1 row): the member's own main photo in their tier
 * ring (when they show it, `show_plan_ring`), their nickname, the plan name in text (rings always
 * carry it, [TR §2.1]) and the verified mark. It is the button that opens the menu (D3), as the
 * "Open menu" button before it did, and its label says so first. From `GET /v1/me`, the answer
 * D14 reads; while it loads, a blank avatar and the button still opens the menu.
 */
export const MeButton = ({ onPress }: { onPress: () => void }) => {
  const t = useTranslate();
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: settingsCalls.settings });
  const verifiedColour = useThemeColor('fg');
  const data = me.data;
  const tier = data ? tierOf(data.role) : null;
  const photo = data ? mainPhoto(data.media) : null;
  const nickname = data?.profile?.nickname ?? data?.first_name ?? '';
  const plan = tier ? t(`me.tier.${tier}`) : '';
  const verified = data?.is_verified === true;
  const label = [t('menu.open'), nickname, plan, verified ? t('settings.verified') : '']
    .filter((part) => part !== '')
    .join(', ');
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={4}
      className="min-h-touch flex-row items-center gap-2 active:opacity-80"
      testID="specs.menu"
    >
      <TierAvatar
        uri={photo?.url ?? null}
        ring={tier && settings.data?.show_plan_ring ? RING_COLOUR[tier] : null}
        dashed={tier === 'basic'}
        label={null}
        size={SIZE}
        testID="specs.me"
      />
      {data ? (
        <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
          <View className="flex-row items-center gap-1">
            <Text className="font-title" numberOfLines={1} testID="specs.me.nickname">
              {nickname}
            </Text>
            {verified ? (
              <Feather
                name="check-circle"
                size={14}
                color={verifiedColour}
                testID="specs.me.verified"
              />
            ) : null}
          </View>
          <Text variant="caption" muted testID="specs.me.plan">
            {plan}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
};
