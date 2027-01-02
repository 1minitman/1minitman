import { Button } from '@1minitman/ui-native';
import { useRouter, type Href } from 'expo-router';
import { useTranslate } from '@/lib/i18n';
import { upsellTarget } from '@/lib/upsell';

/**
 * An upsell's button (P-1436): "Get Premium", "Get Gold", or "See plans" when the API named no
 * plan, opening D15 with that plan picked. Nothing at all for B0 until it exists, or for an upsell
 * this build does not know. Copy: placeholders (GAP-MOD10-128).
 */
export const UpsellButton = ({
  upsell,
  testID,
  variant = 'secondary',
}: {
  upsell: string | null | undefined;
  testID: string;
  variant?: 'primary' | 'secondary' | 'ghost';
}) => {
  const t = useTranslate();
  const router = useRouter();
  const target = upsellTarget(upsell);
  if (!target) return null;
  const label =
    target.plan === 'gold'
      ? t('upsell.gold')
      : target.plan === 'premium'
        ? t('upsell.premium')
        : t('upsell.seePlans');
  return (
    <Button
      label={label}
      variant={variant}
      onPress={() => router.push(target.href as Href)}
      testID={testID}
    />
  );
};
