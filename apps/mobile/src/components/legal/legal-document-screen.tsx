import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { MarkdownView } from '@/components/help/markdown-view';
import { clientError, toAppError } from '@/lib/errors';
import { dateLocale, fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import {
  isLegalViewKind,
  legalDocumentKey,
  readLegalDocument,
  savedLegalDocument,
  type LegalDocument,
  type LegalViewKind,
} from '@/lib/legal';
import { useIsOnline } from '@/lib/network';
import { usePreferencesStore } from '@/stores/preferences';

/** The name each document goes by where the app names it (C5's words). */
export const LEGAL_NAME: Readonly<Record<LegalViewKind, MessageKey>> = {
  terms: 'auth.setUp.rules.terms',
  privacy: 'auth.setUp.rules.privacy',
  guidelines: 'auth.setUp.rules.guidelines',
};

const VersionLine = ({ document }: { document: LegalDocument }) => {
  const t = useTranslate();
  const locale = usePreferencesStore((state) => state.locale);
  const date = document.effective_at
    ? new Intl.DateTimeFormat(dateLocale(locale), { dateStyle: 'long' }).format(
        new Date(document.effective_at),
      )
    : null;
  return (
    <Text variant="caption" muted testID="legal.version">
      {date
        ? fillMessage(t('legal.versionEffective'), { version: document.version, date })
        : fillMessage(t('legal.version'), { version: document.version })}
    </Text>
  );
};

/**
 * LG1 Terms, LG2 Privacy Policy and LG3 Community Guidelines, read-only (P-1111, TRX-885; Apple
 * 5.1.1(i)): the title, the version and when it is in effect, the short version in a box, then the
 * body. Both are Markdown drawn by H1A's safe subset (no HTML, images dropped, links only to https
 * or allow-listed screens). Loading shows a skeleton; a failure says why with Retry; offline, the
 * copy last read on this device is shown with its version, and with none the offline message and
 * Retry. A copy kept from before is shown at once and read again behind it.
 */
export const LegalDocumentScreen = ({ kind }: { kind: string | undefined }) => {
  const t = useTranslate();
  const router = useRouter();
  const online = useIsOnline();
  const locale = usePreferencesStore((state) => state.locale);
  const known = isLegalViewKind(kind) ? kind : null;
  const read = useQuery({
    queryKey: legalDocumentKey(known ?? 'terms', locale),
    queryFn: () => readLegalDocument(known!, locale),
    enabled: known !== null,
    initialData: () => (known ? savedLegalDocument(known, locale) : undefined),
    // A kept copy is shown at once but always read again.
    initialDataUpdatedAt: 0,
  });
  const document = known ? read.data : undefined;

  // An unknown document (a stale link) is not found; offline with nothing kept, the offline words.
  const failure = !known
    ? t('error.not_found')
    : read.error
      ? errorText(t, toAppError(read.error))
      : online === false
        ? errorText(t, clientError('no_connection'))
        : null;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID={`screen.legal.${known ?? 'unknown'}`}>
      <View className="px-4">
        <AuthHeader title={known ? t(LEGAL_NAME[known]) : undefined} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="px-4 pb-10">
        <View className="w-full max-w-[640px] gap-4 self-center">
          {document ? (
            <>
              <View className="gap-1">
                <Text variant="h2" accessibilityRole="header" testID="legal.title">
                  {document.title}
                </Text>
                <VersionLine document={document} />
              </View>
              {document.short_version_md.trim() ? (
                <View className="rounded bg-surface p-4">
                  <MarkdownView markdown={document.short_version_md} testID="legal.short" />
                </View>
              ) : null}
              <MarkdownView markdown={document.body_md} testID="legal.body" />
            </>
          ) : failure ? (
            <View className="gap-3">
              <ErrorText testID="legal.error">{failure}</ErrorText>
              {known ? (
                <Button
                  label={t('common.retry')}
                  variant="secondary"
                  onPress={() => void read.refetch()}
                  testID="legal.retry"
                />
              ) : null}
            </View>
          ) : (
            <View
              className="gap-2"
              accessibilityRole="progressbar"
              accessibilityLabel={known ? t(LEGAL_NAME[known]) : undefined}
              testID="legal.loading"
            >
              <Skeleton className="h-8 w-3/4 rounded" />
              <Skeleton className="h-32 w-full rounded" />
            </View>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};
