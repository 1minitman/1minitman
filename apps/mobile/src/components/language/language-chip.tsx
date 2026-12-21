import { Text } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { Pressable } from 'react-native';
import { useTranslate } from '@/lib/i18n';
import { usePreferencesStore } from '@/stores/preferences';

/** The "EN" chip on A1–A5 (P-0733): the current language's code; it opens OB2. */
export const LanguageChip = () => {
  const t = useTranslate();
  const router = useRouter();
  const locale = usePreferencesStore((state) => state.locale);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('ob2.chip')}
      onPress={() => router.push('/language')}
      className="h-11 min-w-11 items-center justify-center rounded px-2"
      testID="language.chip"
    >
      <Text variant="label">{locale.toUpperCase()}</Text>
    </Pressable>
  );
};
