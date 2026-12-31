import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useQuery } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { useEffect, useState, type ComponentProps } from 'react';
import { Linking, Pressable, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { useConfigSection } from '@/lib/config';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import {
  FEEDBACK_MAX,
  HELP_KEY,
  helpCalls,
  queueFeedback,
  type HelpArticleSummary,
} from '@/lib/help';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { LEGAL_NAME } from '@/components/legal/legal-document-screen';
import { LEGAL_VIEW_KINDS, legalRoute } from '@/lib/legal';

type FeatherName = ComponentProps<typeof Feather>['name'];
const SEARCH_DEBOUNCE_MS = 350;

/** A topic's icon by the seeded names (MOD-14 §3.3), else a plain help icon. */
const ICONS: Record<string, FeatherName> = {
  rocket: 'send',
  badge: 'award',
  heart: 'heart',
  users: 'users',
  card: 'credit-card',
  shield: 'shield',
  lock: 'lock',
  user: 'user',
};

const ArticleRow = ({ article }: { article: HelpArticleSummary }) => {
  const router = useRouter();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push(`/help/${article.slug}` as Href)}
      className="min-h-touch justify-center border-b border-border py-2"
      testID={`help.article.${article.slug}`}
    >
      <Text>{article.title}</Text>
      {article.summary ? (
        <Text variant="body-sm" muted>
          {article.summary}
        </Text>
      ) : null}
    </Pressable>
  );
};

/** P-1013 (TRX-789) M17: `GET /v1/help/articles` takes `q` of at most 100 characters (contract). */
const HELP_QUERY_MAX = 100;

/**
 * H1 Help & feedback (MOD-14-MOB-01, P-0718; plan §3.2 and §7). Search (debounced), topics and
 * popular articles open H1A; "Email us" uses config `contacts.help` (GAP-MOD14-10, TRX-035);
 * feedback (1–5 and up to 500 characters) goes through the outbox, so it is sent once, offline
 * too. "Chat with support" opens H1B (P-0878). Terms, Privacy Policy and Community Guidelines open
 * LG1–LG3 (P-1193, TRX-967; read-only, P-1111), for every member, suspended or banned too; "Privacy &
 * data" (LG6) waits for MOD-16. Offline, what was read stays on screen.
 */
export default function Help() {
  // P-1075: placeholders in fg-3 (4.5:1 or more on bg in both themes), as TextField does.
  const placeholderColor = useThemeColor('fg-3');
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const online = useIsOnline();
  const locale = usePreferencesStore((state) => state.locale);
  const contacts = useConfigSection('contacts');
  // A suspended or banned member reads help (P-0785) but cannot send feedback or support mail
  // from here: those stay with the default guard (GAP-MOD14-64).
  const blocked = useSessionStore(
    (state) => state.member?.status === 'suspended' || state.member?.status === 'banned',
  );
  const select = useHaptic('selection');
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState<string | null>(null);
  const [rating, setRating] = useState(0);
  const [text, setText] = useState('');
  const [sent, setSent] = useState<'sent' | 'queued' | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const categories = useQuery({
    queryKey: [...HELP_KEY, 'categories', locale],
    queryFn: () => helpCalls.categories(locale),
  });
  const listing = query || topic;
  const articles = useQuery({
    queryKey: [...HELP_KEY, 'articles', locale, query, topic],
    queryFn: () =>
      helpCalls.articles({
        locale,
        ...(query ? { q: query } : {}),
        ...(topic && !query ? { category: topic } : {}),
        ...(!listing ? { popular: true } : {}),
      }),
  });

  const send = () => {
    if (rating < 1) return;
    if (queueFeedback(rating, text) === null) return;
    setSent(online === false ? 'queued' : 'sent');
    setRating(0);
    setText('');
  };

  const email = contacts?.help ?? null;
  const loadError = categories.error ?? articles.error;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H1">
      <View className="px-4">
        <AuthHeader title={t('help.title')} onBack={() => router.back()} />
      </View>
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="gap-5 px-4 pb-10"
          keyboardShouldPersistTaps="handled"
        >
          <Text variant="h2" accessibilityRole="header">
            {t('help.heading')}
          </Text>
          <TextInput
            value={typed}
            onChangeText={setTyped}
            placeholder={t('help.search')}
            placeholderTextColor={placeholderColor}
            maxFontSizeMultiplier={2}
            accessibilityLabel={t('help.search')}
            returnKeyType="search"
            className="min-h-touch rounded border border-border-strong px-3 text-16 text-fg"
            maxLength={HELP_QUERY_MAX}
            testID="help.search"
          />

          {loadError && !articles.data && !categories.data ? (
            <View className="gap-3">
              <ErrorText testID="help.error">{errorText(t, toAppError(loadError))}</ErrorText>
              <Button
                label={t('common.retry')}
                variant="secondary"
                onPress={() => {
                  void categories.refetch();
                  void articles.refetch();
                }}
                testID="help.retry"
              />
            </View>
          ) : null}

          {!listing && categories.data ? (
            <View className="gap-1" testID="help.topics">
              <Text variant="label">{t('help.topics')}</Text>
              {categories.data.map((category) => (
                <Pressable
                  key={category.key}
                  accessibilityRole="button"
                  onPress={() => {
                    select();
                    setTopic(category.key);
                  }}
                  className="min-h-touch flex-row items-center gap-3"
                  testID={`help.topic.${category.key}`}
                >
                  <Feather name={ICONS[category.icon] ?? 'help-circle'} size={18} color={fg} />
                  <Text>
                    {(t(category.title_key as MessageKey) as string | undefined) ?? category.key}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          <View className="gap-1" testID="help.articles">
            {!listing ? <Text variant="label">{t('help.popular')}</Text> : null}
            {topic && !query ? (
              <Button
                label={t('help.allTopics')}
                variant="ghost"
                onPress={() => setTopic(null)}
                testID="help.topic.clear"
              />
            ) : null}
            {articles.isPending ? (
              <Skeleton className="h-16 w-full rounded" />
            ) : articles.error && !articles.data && categories.data ? (
              // P-1013 (TRX-789) M17: the articles failed while the topics loaded; said here, not
              // left blank (the whole-screen error above covers both failing).
              <View className="gap-3">
                <ErrorText testID="help.articles.error">
                  {errorText(t, toAppError(articles.error))}
                </ErrorText>
                <Button
                  label={t('common.retry')}
                  variant="secondary"
                  onPress={() => void articles.refetch()}
                  testID="help.articles.retry"
                />
              </View>
            ) : articles.data?.length === 0 && query ? (
              <Text muted testID="help.search.empty">
                {fillMessage(t('help.search.empty'), { q: query })}
              </Text>
            ) : (
              articles.data?.map((article) => <ArticleRow key={article.slug} article={article} />)
            )}
          </View>

          {blocked ? null : (
            <View className="gap-1" testID="help.contact">
              <Text variant="label">{t('help.contact')}</Text>
              <Button
                label={t('help.chat.open')}
                variant="secondary"
                onPress={() => router.push('/help/chat')}
                testID="help.chat"
              />
              {email ? (
                <Button
                  label={fillMessage(t('help.email'), { email })}
                  variant="secondary"
                  onPress={() => void Linking.openURL(`mailto:${email}`).catch(() => undefined)}
                  testID="help.email"
                />
              ) : null}
            </View>
          )}

          {blocked ? null : (
            <View className="gap-2" testID="help.feedback">
              <Text variant="title">{t('help.feedback.title')}</Text>
              <View className="flex-row gap-2" accessibilityRole="radiogroup">
                {[1, 2, 3, 4, 5].map((value) => (
                  <Pressable
                    key={value}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: rating === value }}
                    accessibilityLabel={fillMessage(t('help.feedback.rating'), { count: value })}
                    onPress={() => {
                      select();
                      setRating(value);
                      setSent(null);
                    }}
                    className="h-11 w-11 items-center justify-center"
                    testID={`help.rating.${value}`}
                  >
                    <Feather
                      name="star"
                      size={24}
                      color={fg}
                      style={{ opacity: value <= rating ? 1 : 0.3 }}
                    />
                  </Pressable>
                ))}
              </View>
              <TextInput
                multiline
                value={text}
                onChangeText={(next) => setText(next.slice(0, FEEDBACK_MAX))}
                placeholder={t('help.feedback.placeholder')}
                placeholderTextColor={placeholderColor}
                maxFontSizeMultiplier={2}
                accessibilityLabel={t('help.feedback.placeholder')}
                className="min-h-[96px] rounded border border-border-strong p-3 text-16 text-fg"
                testID="help.feedback.text"
              />
              <Text variant="caption" muted className="text-right" testID="help.feedback.count">
                {fillMessage(t('help.feedback.count'), { count: text.length, max: FEEDBACK_MAX })}
              </Text>
              <Button
                label={t('help.feedback.send')}
                disabled={rating < 1}
                onPress={send}
                testID="help.feedback.send"
              />
              {sent ? (
                <Text muted testID="help.feedback.done">
                  {t(sent === 'queued' ? 'help.feedback.queued' : 'help.feedback.sent')}
                </Text>
              ) : null}
            </View>
          )}

          <View className="gap-1" testID="help.legal">
            {LEGAL_VIEW_KINDS.map((kind) => (
              <Button
                key={kind}
                label={t(LEGAL_NAME[kind])}
                variant="ghost"
                onPress={() => router.push(legalRoute(kind) as Href)}
                testID={`help.legal.${kind}`}
              />
            ))}
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
