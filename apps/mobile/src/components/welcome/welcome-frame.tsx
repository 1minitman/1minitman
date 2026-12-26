import type { MessageKey } from '@1minitman/i18n';
import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import type { ReactNode } from 'react';
import { Image, Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import wordmarkInk from '../../../assets/images/wordmark-ink.png';
import wordmarkPaper from '../../../assets/images/wordmark-paper.png';
import { AUTH_LINKS, linkFor, type AuthLinks } from '@/lib/auth/links';
import { SIGN_UP_ROUTE, WELCOME_STEPS, welcomeRoute } from '@/lib/auth/welcome-routes';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { useScheme } from '@1minitman/ui-native';
import { LanguageChip } from '@/components/language/language-chip';

// The wordmark is outlined artwork from the brand pack; it is never retyped in a font.
const WORDMARK = { light: wordmarkInk, dark: wordmarkPaper };

/** The title of each welcome screen (A1–A4); A1's is "Welcome to" and the wordmark. */
export const WELCOME_TITLES: Record<number, MessageKey> = {
  1: 'welcome.1.titleLead',
  2: 'welcome.2.title',
  3: 'welcome.3.title',
  4: 'welcome.4.title',
};
const BODIES: Record<number, MessageKey> = {
  1: 'welcome.1.body',
  2: 'welcome.2.body',
  3: 'welcome.3.body',
  4: 'welcome.4.body',
};

export interface WelcomeFrameProps {
  /** 1 to 4: A1 to A4. */
  step: number;
  /** The picture in the middle of the screen (GAP-MOD03-97: A1, A2 and A4 have none yet). */
  hero?: ReactNode;
  /** False when the picture holds its own controls (A3): then it is not one link to the next screen. */
  heroIsLink?: boolean;
  /** Where the welcome links go; the build's own by default, tests pass their own. */
  links?: AuthLinks;
}

/**
 * The frame of the four welcome screens (A1–A4, MOD-03-MOB-02): the mark, Skip, the picture, the
 * screen dots, the title and its line, then Get started and the sign-in link. A link whose
 * screen is not built yet is not shown (`AUTH_LINKS`).
 */
export const WelcomeFrame = ({
  step,
  hero,
  heroIsLink = true,
  links = AUTH_LINKS,
}: WelcomeFrameProps) => {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const scheme = useScheme();
  const tap = useHaptic('selection');
  const go = (href: string) => {
    tap();
    router.push(href as never);
  };
  const next = step < WELCOME_STEPS ? step + 1 : null;
  const signIn = linkFor('signIn', links);

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-2" testID={`welcome.${step}`}>
      <View className="h-11 flex-row items-center justify-between">
        <View accessible accessibilityRole="image" accessibilityLabel={t('brand.name')}>
          <PairMark height={28} color={fg} />
        </View>
        <View className="flex-row items-center">
          <LanguageChip />
          {step < WELCOME_STEPS ? (
            <Pressable
              accessibilityRole="link"
              testID="welcome.skip"
              className="h-11 justify-center px-2"
              onPress={() => go(SIGN_UP_ROUTE)}
            >
              <Text variant="title">{t('welcome.skip')}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {next && heroIsLink ? (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={fillMessage(t('welcome.next'), { title: t(WELCOME_TITLES[next]!) })}
          testID="welcome.hero"
          className="flex-1 items-center justify-center"
          onPress={() => go(welcomeRoute(next))}
        >
          {hero}
        </Pressable>
      ) : (
        <View
          testID={heroIsLink ? 'welcome.hero' : undefined}
          className="flex-1 items-center justify-center"
        >
          {hero}
        </View>
      )}

      <View className="min-h-touch flex-row justify-center">
        {Array.from({ length: WELCOME_STEPS }, (_, index) => index + 1).map((dot) => (
          <Pressable
            key={dot}
            accessibilityRole="link"
            accessibilityLabel={fillMessage(t('welcome.screen'), {
              step: dot,
              total: WELCOME_STEPS,
            })}
            accessibilityState={{ selected: dot === step }}
            testID={`welcome.dot.${dot}`}
            className="min-h-touch min-w-touch items-center justify-center"
            onPress={() => (dot === step ? undefined : go(welcomeRoute(dot)))}
          >
            <View
              className={
                dot === step
                  ? 'h-2 w-2 rounded-full bg-fg'
                  : 'h-2 w-2 rounded-full border-[1.5px] border-border-strong'
              }
            />
          </Pressable>
        ))}
      </View>

      <View className="mt-3 gap-3">
        {step === 1 ? (
          <View
            accessible
            accessibilityRole="header"
            accessibilityLabel={`${t('welcome.1.titleLead')} ${t('brand.name')}`}
            className="gap-2"
          >
            <Text variant="h1">{t('welcome.1.titleLead')}</Text>
            <Image
              source={WORDMARK[scheme]}
              style={{ width: 155, height: 26 }}
              resizeMode="contain"
            />
          </View>
        ) : (
          <Text variant="h1" accessibilityRole="header">
            {t(WELCOME_TITLES[step]!)}
          </Text>
        )}
        <Text muted>{t(BODIES[step]!)}</Text>
      </View>

      <View className="mt-7 gap-2">
        <Button
          label={t('welcome.getStarted')}
          testID="welcome.cta.getStarted"
          onPress={() => go(SIGN_UP_ROUTE)}
        />
        {signIn ? (
          <Button
            label={t('welcome.signIn')}
            variant="ghost"
            testID="welcome.cta.signIn"
            onPress={() => go(signIn)}
          />
        ) : null}
      </View>
    </SafeAreaView>
  );
};
