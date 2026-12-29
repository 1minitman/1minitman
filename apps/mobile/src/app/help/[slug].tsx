import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { MarkdownView } from '@/components/help/markdown-view';
import { toAppError } from '@/lib/errors';
import { HELP_KEY, hasVoted, helpCalls, queueOpenedChat, voteOnce } from '@/lib/help';
import { linkTargetOf } from '@/lib/help-markdown';
import { errorText, useTranslate } from '@/lib/i18n';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';

/** A step as A27 stores it: a string, or an object with `text`; anything else is skipped. */
const stepText = (step: unknown): string | null => {
  if (typeof step === 'string') return step.trim() || null;
  if (step && typeof step === 'object' && typeof (step as { text?: unknown }).text === 'string') {
    return (step as { text: string }).text.trim() || null;
  }
  return null;
};

/**
 * H1A Help article (MOD-14-MOB-02, P-0718; plan §3.2). Title, summary, steps and the body in the
 * safe Markdown subset (no HTML, links only to https or allow-listed screens); the call to action
 * only when its screen is built; related articles; "Was this helpful?" once per article on this
 * device, queued offline. An article shown in English for another language says so.
 * P-1193 (TRX-967; MOD-14 plan, H1A "No → Chat with us"): right after "No", "Chat with us" opens
 * H1B for this article. It marks the vote `opened_chat` and the chat's new ticket carries the
 * article's id (`help_article_id`, P-1215). A suspended or banned member, who has no chat from H1
 * (GAP-MOD14-64), is not offered it here either.
 */
export default function HelpArticle() {
  const t = useTranslate();
  const router = useRouter();
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const locale = usePreferencesStore((state) => state.locale);
  const article = useQuery({
    queryKey: [...HELP_KEY, 'article', slug, locale],
    queryFn: () => helpCalls.article(slug, locale),
  });
  const [voted, setVoted] = useState(() => hasVoted(slug));
  // "No" in this visit: the chat is offered under the thanks.
  const [saidNo, setSaidNo] = useState(false);
  const blocked = useSessionStore(
    (state) => state.member?.status === 'suspended' || state.member?.status === 'banned',
  );

  const data = article.data;
  const cta = data?.cta_deep_link ? linkTargetOf(data.cta_deep_link) : null;
  const steps = (data?.steps ?? []).map(stepText).filter((step): step is string => step !== null);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H1A">
      <View className="px-4">
        <AuthHeader title={t('help.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-10">
        {!data ? (
          article.error ? (
            <View className="gap-3">
              <ErrorText testID="h1a.error">
                {toAppError(article.error).reason === 'not_found'
                  ? t('help.article.notFound')
                  : errorText(t, toAppError(article.error))}
              </ErrorText>
              <Button
                label={t('common.retry')}
                variant="secondary"
                onPress={() => void article.refetch()}
                testID="h1a.retry"
              />
            </View>
          ) : (
            <View className="gap-2" testID="h1a.loading">
              <Skeleton className="h-8 w-3/4 rounded" />
              <Skeleton className="h-32 w-full rounded" />
            </View>
          )
        ) : (
          <>
            <Text variant="h2" accessibilityRole="header" testID="h1a.title">
              {data.title}
            </Text>
            {data.fallback ? (
              <Text variant="caption" muted testID="h1a.fallback">
                {t('help.article.fallback')}
              </Text>
            ) : null}
            {data.summary ? <Text muted>{data.summary}</Text> : null}
            {steps.length > 0 ? (
              <View className="gap-1" testID="h1a.steps">
                <Text variant="title">{t('help.article.steps')}</Text>
                {steps.map((step, index) => (
                  <Text key={index}>{`${index + 1}. ${step}`}</Text>
                ))}
              </View>
            ) : null}
            <MarkdownView markdown={data.body_md} testID="h1a.body" />
            {cta?.kind === 'app' && data.cta_label_key ? (
              <Button
                label={(t(data.cta_label_key as MessageKey) as string | undefined) ?? ''}
                onPress={() => router.push(cta.route as Href)}
                testID="h1a.cta"
              />
            ) : null}
            {data.related.length > 0 ? (
              <View className="gap-1" testID="h1a.related">
                <Text variant="title">{t('help.article.related')}</Text>
                {data.related.map((related) => (
                  <Button
                    key={related}
                    label={related.replace(/-/g, ' ')}
                    variant="ghost"
                    onPress={() => router.push(`/help/${related}` as Href)}
                    testID={`h1a.related.${related}`}
                  />
                ))}
              </View>
            ) : null}
            <View className="gap-2" testID="h1a.vote">
              {voted ? (
                <>
                  <Text muted testID="h1a.voted">
                    {t('help.article.voted')}
                  </Text>
                  {saidNo && !blocked ? (
                    <Button
                      label={t('help.article.chat')}
                      variant="secondary"
                      onPress={() => {
                        queueOpenedChat(slug, data.locale);
                        router.push({ pathname: '/help/chat', params: { article: data.id } });
                      }}
                      testID="h1a.chat"
                    />
                  ) : null}
                </>
              ) : (
                <>
                  <Text variant="title">{t('help.article.helpful')}</Text>
                  <View className="flex-row gap-2">
                    {([true, false] as const).map((helpful) => (
                      <View key={String(helpful)} className="flex-1">
                        <Button
                          label={t(helpful ? 'help.article.yes' : 'help.article.no')}
                          variant="secondary"
                          onPress={() => {
                            if (!voteOnce(slug, data.locale, helpful)) return;
                            setVoted(true);
                            setSaidNo(!helpful);
                          }}
                          testID={`h1a.vote.${helpful ? 'yes' : 'no'}`}
                        />
                      </View>
                    ))}
                  </View>
                </>
              )}
            </View>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
