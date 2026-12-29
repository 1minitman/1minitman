import { PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useRouter } from 'expo-router';
import { Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AUTH_LINKS, linkFor, type AuthLinks } from '@/lib/auth/links';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { LanguageChip } from '@/components/language/language-chip';
import { useFlag } from '@/stores/flags';

export interface SignUpStartProps {
  /** Where the links go; the build's own by default, tests pass their own. */
  links?: AuthLinks;
}

/** The parts of a message around its `{name}` places, so a place can be drawn as a link. */
export const splitPlaces = (message: string): { text: string; place?: string }[] =>
  message
    .split(/(\{\w+\})/)
    .filter((part) => part !== '')
    .map((part) => {
      const place = /^\{(\w+)\}$/.exec(part)?.[1];
      return place ? { text: part, place } : { text: part };
    });

/**
 * A5, how to join (board M-A5): e-mail, Google or Apple, the privacy promise, the terms line and
 * the way to sign in. A choice whose screen is not built yet is not shown. Terms and Privacy
 * Policy open LG1 and LG2 in the app (P-1111; `AUTH_LINKS`, GAP-MOD03-91). While
 * `registration.open` is off, sign-ups are paused: A5 says so and offers no way to join, only the
 * way to sign in (P-0946, the behaviour half of GAP-MOD03-09).
 */
export const SignUpStart = ({ links = AUTH_LINKS }: SignUpStartProps) => {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const fg2 = useThemeColor('fg-2');
  const tap = useHaptic('selection');
  const go = (href: string) => {
    tap();
    router.push(href as never);
  };
  const choices = [
    {
      link: 'emailSignUp',
      label: t('auth.signUp.start.email'),
      testID: 'signUp.email',
      icon: 'mail',
    },
    { link: 'google', label: t('auth.signUp.start.google'), testID: 'signUp.google' },
    { link: 'apple', label: t('auth.signUp.start.apple'), testID: 'signUp.apple' },
  ] as const;
  const legal = {
    terms: t('auth.signUp.start.terms'),
    privacy: t('auth.signUp.start.privacyPolicy'),
  };
  const legalLinks: Record<string, string | null> = {
    terms: linkFor('terms', links),
    privacy: linkFor('privacy', links),
  };
  const signIn = linkFor('signIn', links);
  const open = useFlag('registration.open');

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-2" testID="signUp">
      <View className="h-11 flex-row items-center justify-between">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('auth.back')}
          testID="nav.back"
          className="-ml-2.5 h-11 w-11 items-center justify-center"
          onPress={() => {
            tap();
            router.back();
          }}
        >
          <Feather name="chevron-left" size={24} color={fg} />
        </Pressable>
        <LanguageChip />
      </View>

      <View className="flex-1 justify-center">
        <View className="items-center gap-5">
          <View accessible accessibilityRole="image" accessibilityLabel={t('brand.name')}>
            <PairMark height={68} color={fg} />
          </View>
          <View className="gap-2">
            <Text variant="h1" accessibilityRole="header" className="text-center">
              {t(open ? 'auth.signUp.start.title' : 'auth.signUp.paused.title')}
            </Text>
            <Text muted className="text-center" testID={open ? undefined : 'signUp.paused'}>
              {t(open ? 'auth.signUp.start.body' : 'error.registration_closed')}
            </Text>
          </View>
        </View>

        <View className="mt-9 gap-3">
          {(open ? choices : []).map((choice) => {
            const href = linkFor(choice.link, links);
            if (!href) return null;
            return (
              <Pressable
                key={choice.link}
                accessibilityRole="link"
                testID={choice.testID}
                className="h-[52px] flex-row items-center justify-center gap-2.5 rounded border border-border-strong"
                onPress={() => go(href)}
              >
                {'icon' in choice ? <Feather name={choice.icon} size={20} color={fg} /> : null}
                <Text variant="title">{choice.label}</Text>
              </Pressable>
            );
          })}
        </View>

        <View className="mt-5 flex-row items-start gap-2.5 rounded bg-surface p-3">
          <Feather name="shield" size={18} color={fg2} />
          <Text variant="body-sm" muted className="flex-1">
            {t('auth.signUp.start.privacy')}
          </Text>
        </View>
      </View>

      <View className="gap-3">
        <Text variant="caption" className="text-center text-fg-3" testID="signUp.agree">
          {splitPlaces(t('auth.signUp.start.agree')).map((part, index) => {
            if (!part.place) return part.text;
            const word = legal[part.place as keyof typeof legal] ?? part.text;
            const href = legalLinks[part.place];
            return href ? (
              <Text
                key={index}
                variant="caption"
                accessibilityRole="link"
                className="font-title text-fg-2"
                onPress={() => go(href)}
                testID={`signUp.link.${part.place}`}
              >
                {word}
              </Text>
            ) : (
              word
            );
          })}
        </Text>
        {signIn ? (
          <Text variant="body-sm" muted className="text-center">
            {t('auth.signUp.start.member')}{' '}
            <Text
              variant="body-sm"
              accessibilityRole="link"
              testID="signUp.signIn"
              className="font-title underline"
              onPress={() => go(signIn)}
            >
              {t('auth.signUp.start.signIn')}
            </Text>
          </Text>
        ) : null}
      </View>
    </SafeAreaView>
  );
};
