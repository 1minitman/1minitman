import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { Linking, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { Row, Section, SwitchRow } from '@/components/settings/rows';
import { SensitiveConsentSheet } from '@/components/settings/sensitive-consent-sheet';
import { ExportPanel } from '@/components/standing/export-panel';
import { securityCalls, SESSIONS_KEY } from '@/lib/auth/security';
import { longDate } from '@/lib/billing';
import { useConfigSection } from '@/lib/config';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { legalDocumentKey, legalRoute, readLegalDocument } from '@/lib/legal';
import { useIsOnline } from '@/lib/network';
import {
  CONSENTS_KEY,
  privacyCalls,
  type MyConsents,
  type SensitiveConsentKind,
} from '@/lib/privacy';
import { STANDING_KEY, standingCalls } from '@/lib/standing';
import { usePreferencesStore } from '@/stores/preferences';

const SENSITIVE: readonly SensitiveConsentKind[] = ['genotype', 'faith'];

/**
 * LG6 Privacy and data (MOD-16-MOB-02, P-1439, TRX-1214), from D17. In plan 3.2's order:
 * "Download my data" (H6's panel, shared), the sensitive-data switches (genotype, faith), the
 * consent history, devices and sessions (PM5), the Data Protection Officer's address when config
 * has one, the Privacy Policy and Terms, and last "Delete my account" (AS2) while the account
 * status offers it. A switch never changes on its own: switching on opens the consent sheet
 * ("I agree"), switching off asks first (api-coordinator, 2 Jan 2027); offline, nothing changes.
 * Hidden: marketing opt-in (GAP-MOD16-73: `POST /v1/consents` refuses the kind, 422 `not_allowed`) and
 * face data (PM4, MOD-06, not built).
 */
export default function Privacy() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline() !== false;
  const contacts = useConfigSection('contacts');
  const dpo = contacts?.privacy ?? null;

  const consents = useInfiniteQuery({
    queryKey: CONSENTS_KEY,
    queryFn: ({ pageParam }) => privacyCalls.consents(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: MyConsents) =>
      page.has_more ? (page.next_cursor ?? undefined) : undefined,
  });
  const sessions = useQuery({ queryKey: SESSIONS_KEY, queryFn: securityCalls.sessions });
  const standing = useQuery({ queryKey: STANDING_KEY, queryFn: standingCalls.read });
  const policy = useQuery({
    queryKey: legalDocumentKey('privacy', locale),
    queryFn: () => readLegalDocument('privacy', locale),
  });

  const [asking, setAsking] = useState<{ kind: SensitiveConsentKind; on: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const current = consents.data?.pages[0]?.current ?? [];
  const row = (kind: string) => current.find((item) => item.kind === kind);
  const isOn = (kind: SensitiveConsentKind) => row(kind)?.action === 'granted';
  const history = consents.data?.pages.flatMap((page) => page.items) ?? [];

  const confirm = async () => {
    if (!asking || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await privacyCalls.setSensitive(asking.kind, asking.on);
      await queryClient.invalidateQueries({ queryKey: CONSENTS_KEY });
      setAsking(null);
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    if (busy) return;
    setAsking(null);
    setFailure(null);
  };

  const loadError = consents.error;
  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.LG6">
      <ScrollView contentContainerClassName="grow px-4 pb-8">
        <AuthHeader onBack={() => router.back()} title={t('lg6.title')} />
        {loadError ? (
          <View className="mt-3">
            <ErrorText testID="lg6.error">{errorText(t, toAppError(loadError))}</ErrorText>
          </View>
        ) : null}

        <View className="mt-4">
          <ExportPanel locale={locale} contact={dpo} online={online} />
        </View>

        <Section label={t('lg6.sensitive')}>
          {consents.isPending ? (
            <Skeleton className="h-13" />
          ) : (
            SENSITIVE.map((kind) => {
              const on = isOn(kind);
              const eraseBy = !on ? row(kind)?.erase_by : null;
              return (
                <SwitchRow
                  key={kind}
                  label={t(`lg6.kind.${kind}`)}
                  hint={
                    eraseBy
                      ? fillMessage(t('lg6.off.body'), { date: longDate(eraseBy, locale) })
                      : t('lg6.sensitiveHint')
                  }
                  value={on}
                  onChange={(next) => setAsking({ kind, on: next })}
                  disabled={!online || loadError !== null}
                  testID={`lg6.${kind}`}
                />
              );
            })
          )}
        </Section>

        <Section label={t('lg6.history')}>
          {consents.isPending ? (
            <Skeleton className="h-13" />
          ) : history.length === 0 ? (
            <View className="px-3.5 py-3">
              <Text muted testID="lg6.history.empty">
                {t('lg6.history.empty')}
              </Text>
            </View>
          ) : (
            history.map((item) => (
              <View
                key={item.id}
                accessible
                className="border-b border-border px-3.5 py-2"
                testID={`lg6.history.${item.id}`}
              >
                <Text className="font-title">{t(`lg6.kind.${item.kind}`)}</Text>
                <Text variant="caption" muted>
                  {fillMessage(t('lg6.history.line'), {
                    action: t(`lg6.action.${item.action}`),
                    version: item.version,
                    date: longDate(item.created_at, locale),
                  })}
                </Text>
              </View>
            ))
          )}
        </Section>
        {consents.hasNextPage ? (
          <Button
            label={t('lg6.history.more')}
            variant="ghost"
            disabled={consents.isFetchingNextPage}
            onPress={() => void consents.fetchNextPage()}
            testID="lg6.history.more"
          />
        ) : null}

        <Section label={t('lg6.title')}>
          <Row
            label={t('lg6.sessions')}
            value={
              sessions.data
                ? fillMessage(t('settings.devices'), { count: sessions.data.length })
                : ''
            }
            onPress={() => router.push('/settings/security')}
            testID="lg6.sessions"
          />
          {dpo ? (
            <Row
              label={t('lg6.dpo')}
              value={dpo}
              onPress={() => void Linking.openURL(`mailto:${dpo}`)}
              testID="lg6.dpo"
            />
          ) : null}
          <Row
            label={t('lg6.policy')}
            value=""
            onPress={() => router.push(legalRoute('privacy') as Href)}
            testID="lg6.policy"
          />
          <Row
            label={t('lg6.terms')}
            value=""
            onPress={() => router.push(legalRoute('terms') as Href)}
            testID="lg6.terms"
          />
          {standing.data?.actions.includes('delete') ? (
            <Row
              label={t('deletion.row')}
              value=""
              onPress={() => router.push('/account/delete')}
              testID="lg6.deleteAccount"
            />
          ) : null}
        </Section>
      </ScrollView>

      {asking ? (
        <SensitiveConsentSheet
          kind={asking.kind}
          turningOn={asking.on}
          policyVersion={policy.data?.version ?? null}
          busy={busy}
          failure={failure}
          onConfirm={() => void confirm()}
          onPolicy={() => router.push(legalRoute('privacy') as Href)}
          onClose={close}
        />
      ) : null}
    </SafeAreaView>
  );
}
