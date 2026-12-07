import { LogoRing, Text, useScheme } from '@1minitman/ui-native';
import { Image } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslate } from '@/lib/i18n';
import wordmarkInk from '../../../assets/images/wordmark-ink.png';
import wordmarkPaper from '../../../assets/images/wordmark-paper.png';

// The wordmark is outlined artwork from the brand pack; it is never retyped in a font.
const WORDMARK = { light: wordmarkInk, dark: wordmarkPaper };

/** A0 Splash: the LogoRing, the wordmark and the slogan, while the app starts. */
export const Splash = () => {
  const t = useTranslate();
  const scheme = useScheme();

  return (
    <SafeAreaView className="flex-1 items-center justify-center gap-6 bg-bg" testID="splash.root">
      <LogoRing size={128} label={`${t('brand.name')}. ${t('app.loading')}`} testID="splash.ring" />
      <Image
        source={WORDMARK[scheme]}
        accessibilityIgnoresInvertColors
        // Decoration here: the ring already says the app's name.
        accessible={false}
        style={{ width: 156, height: 26 }}
        resizeMode="contain"
      />
      <Text
        variant="caption"
        className="absolute bottom-12 left-0 right-0 text-center font-title text-fg-3"
        testID="splash.slogan"
      >
        {t('brand.slogan')}
      </Text>
    </SafeAreaView>
  );
};
