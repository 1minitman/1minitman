import type { MemberSettingsUpdate } from '@1minitman/contracts';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, Switch, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { securityCalls, SESSIONS_KEY } from '@/lib/auth/security';
import { session } from '@/lib/auth/session';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { LAPSE_KEY, lapseCalls } from '@/lib/lapse';
import {
  linkedProviders,
  FRESH_ME_MS,
  ME_KEY,
  phoneHint,
  SETTINGS_KEY,
  settingsCalls,
  SIGN_IN_METHODS_KEY,
  type MemberSettings,
} from '@/lib/settings';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { settingsLink, type SettingsLink } from '@/lib/settings-links';
import {
  internationalRows,
  showsBriefingRow,
  showsInternationalRow,
  upgradeCalls,
  upgradeKey,
} from '@/lib/upgrade';
import { useConfigSection } from '@/lib/config';
import { usePreferencesStore } from '@/stores/preferences';
import { useLoadState } from '@/lib/load-state';
import { useIsOnline } from '@/lib/network';
import { STANDING_KEY, standingCalls } from '@/lib/standing';

const THEMES = ['system', 'light', 'dark'] as const;
// P-1308 (TRX-1082): the 1-Minute Intro length (P-1276's `intro_time`), standard first.
const INTRO_TIMES = ['standard', 'extended', 'untimed'] as const;

/**
 * D17 Settings (MOD-03-MOB-08b; board M-D17), the rows the API backs today. ACCOUNT shows the plan,
 * the e-mail and the devices (both opening PM5), the verification, and the phone and the linked
 * providers when there are any; PRIVACY & PRESENCE the plan ring and "Active now"; APP the
 * appearance. Each switch saves at once through `PUT /v1/me/settings` and goes back if refused.
 * A row whose screen is not built opens nothing (`SETTINGS_LINKS`); a row with neither a screen nor
 * a value is not shown. Hidden until their APIs land (GAP-MOD03-104): DISCOVERY, NOTIFICATIONS,
 * read receipts, incognito, trusted contacts, and privacy and data. DELETE ACCOUNT (P-1433) is the
 * last row, shown while `GET /v1/me/account-status` lists `delete`; it opens AS2.
 * ACCESSIBILITY (P-1308): the 1-Minute Intro length the member needs (STD-03 §7.4 rule 7).
 */
export default function Settings() {
  const t = useTranslate();
  const locale = usePreferencesStore((state) => state.locale);
  const languages = useConfigSection('locales');
  const nativeNameOf = (code: string) =>
    languages?.find((language) => language.code === code)?.native_name ?? code.toUpperCase();
  const router = useRouter();
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  // GD2 has nothing to offer while no country but the member's own is open (P-0917).
  const noOtherCountries =
    internationalRows(useConfigSection('countries'), me.data?.country).length === 0;
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: settingsCalls.settings });
  const methods = useQuery({ queryKey: SIGN_IN_METHODS_KEY, queryFn: settingsCalls.signInMethods });
  const sessions = useQuery({ queryKey: SESSIONS_KEY, queryFn: securityCalls.sessions });
  // P-1167: offline or a load that runs long shows the error line, never only skeletons.
  const meLoad = useLoadState(me);
  const settingsLoad = useLoadState(settings);
  const methodsLoad = useLoadState(methods);
  const sessionsLoad = useLoadState(sessions);
  // P-1167 (N7): a switch saves on the server at once, so offline it is off with the reason.
  const offline = useIsOnline() === false;
  // GD3's and GD2's rows (P-0915, P-0917): a Gold member, or one whose Gold flow lists the step. The flow is read
  // only below Gold: a Gold member's read would deliver the Gold pending action meant for GD6.
  // The entitlements decide it as well, since they turn Gold (and open GD6) before /v1/me does;
  // and the read is never repeated on focus or reconnect, which is how the app returns from paying
  // on the web.
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const plan = entitlements.data?.plan === 'gold' ? 'gold' : me.data?.plan;
  // P-1189: Incognito is Gold's (`discovery.incognito`, ADR-0064).
  const incognitoHeld = entitlements.data?.entitlements['discovery.incognito'] === true;
  const goldFlow = useQuery({
    queryKey: upgradeKey('gold'),
    queryFn: () => upgradeCalls.view('gold'),
    enabled: me.data !== undefined && entitlements.data !== undefined && plan !== 'gold',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  // BL6 (P-0898): offered only while a lapse is coming; otherwise the API answers 409 and no row shows.
  const lapse = useQuery({ queryKey: LAPSE_KEY, queryFn: lapseCalls.view, retry: false });
  // P-1433: the Delete account row follows the actions the account status lists.
  const standing = useQuery({ queryKey: STANDING_KEY, queryFn: standingCalls.read });
  const canDelete = standing.data?.actions.includes('delete') ?? false;
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (change: MemberSettingsUpdate) => {
    const before = settings.data;
    if (!before) return;
    setFailure(null);
    // A read still on its way must not overwrite the change shown below.
    await queryClient.cancelQueries({ queryKey: SETTINGS_KEY });
    // Shown at once; the API's answer replaces it, a refusal puts back only the fields this
    // change touched, so another change that succeeded meanwhile stays.
    queryClient.setQueryData<MemberSettings>(SETTINGS_KEY, (now) => ({
      ...(now ?? before),
      ...change,
    }));
    try {
      queryClient.setQueryData(SETTINGS_KEY, await settingsCalls.update(change));
    } catch (thrown) {
      const undo = Object.fromEntries(
        Object.keys(change).map((field) => [field, before[field as keyof MemberSettings]]),
      );
      queryClient.setQueryData<MemberSettings>(SETTINGS_KEY, (now) => ({
        ...(now ?? before),
        ...undo,
      }));
      setFailure(errorText(t, toAppError(thrown)));
    }
  };

  const signOut = async () => {
    if (busy) return;
    setBusy(true);
    await session.signOut();
    router.replace('/');
  };

  const open = (link: SettingsLink) => {
    const route = settingsLink(link);
    return route ? () => router.push(route as Href) : null;
  };
  const providers = methods.data ? linkedProviders(methods.data) : null;
  const phone = methods.data ? phoneHint(methods.data) : null;
  const loadError = meLoad.error ?? settingsLoad.error ?? methodsLoad.error ?? sessionsLoad.error;
  const message = failure ?? (loadError ? errorText(t, loadError) : null);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="settings">
      <ScrollView contentContainerClassName="grow px-4 pb-8">
        <AuthHeader onBack={() => router.back()} title={t('settings.title')} />
        {message ? (
          <View className="mt-3">
            <ErrorText testID="settings.error">{message}</ErrorText>
          </View>
        ) : null}

        <Section label={t('settings.account')}>
          {me.data ? (
            <>
              <Row
                label={t('settings.plan')}
                value={t(`plan.${me.data.plan}`)}
                onPress={open('plan')}
                testID="settings.plan"
              />
              {lapse.data ? (
                <Row
                  label={t('billing.lapse.row')}
                  value=""
                  onPress={() => router.push('/billing/lapse')}
                  testID="settings.lapse"
                />
              ) : null}
              <Row
                label={t('settings.email')}
                value={me.data.email}
                onPress={open('security')}
                testID="settings.email"
              />
              {phone ? (
                <Row
                  label={t('settings.phone')}
                  value={phone}
                  onPress={open('phone')}
                  testID="settings.phone"
                />
              ) : null}
              {providers ? (
                <Row
                  label={t('settings.providers')}
                  value={t(`settings.providers.${providers}`)}
                  onPress={open('providers')}
                  testID="settings.providers"
                />
              ) : null}
              <Row
                label={t('settings.security')}
                value={
                  sessions.data
                    ? fillMessage(t('settings.devices'), { count: sessions.data.length })
                    : ''
                }
                onPress={open('security')}
                testID="settings.security"
              />
              <Row
                label={t('settings.verification')}
                value={me.data.is_verified ? t('settings.verified') : t('settings.notVerified')}
                onPress={open('verification')}
                testID="settings.verification"
              />
            </>
          ) : (
            <Skeleton className="h-52" />
          )}
        </Section>

        {settings.data ? (
          <>
            <Section label={t('settings.presence')}>
              {offline ? (
                <Text variant="body-sm" muted className="px-3.5 pt-1" testID="settings.offline">
                  {t('error.no_connection')}
                </Text>
              ) : null}
              <SwitchRow
                label={t('settings.planRing')}
                hint={t('settings.planRingHint')}
                value={settings.data.show_plan_ring}
                onChange={(on) => void save({ show_plan_ring: on })}
                disabled={offline}
                testID="settings.planRing"
              />
              <SwitchRow
                label={t('settings.activeNow')}
                hint={t('settings.activeNowHint')}
                value={settings.data.show_active_status}
                onChange={(on) => void save({ show_active_status: on })}
                disabled={offline}
                testID="settings.activeNow"
              />
              {/* H5 (P-0751). */}
              <Row
                label={t('settings.blocked')}
                value=""
                onPress={open('blocked')}
                testID="settings.blocked"
              />
              {/* P3 (P-0778). */}
              <Row
                label={t('settings.partnerPreferences')}
                value=""
                onPress={open('partnerPreferences')}
                testID="settings.partnerPreferences"
              />
              {me.data && plan && showsBriefingRow(plan, goldFlow.data) ? (
                <Row
                  label={t('settings.safetyBriefing')}
                  value=""
                  onPress={open('safetyBriefing')}
                  testID="settings.safetyBriefing"
                />
              ) : null}
            </Section>
            {/* P-1189 (TRX-963): D17's DISCOVERY rows. The two switches are P-1034's profile
                settings; Incognito needs Gold (`discovery.incognito`): without it the row is off
                and says so, though a choice kept from Gold can still be turned off. */}
            <Section label={t('settings.discovery')}>
              <Row
                label={t('filters.title')}
                value=""
                onPress={open('filters')}
                testID="settings.filters"
              />
              <SwitchRow
                label={t('settings.showDistance')}
                hint={t('settings.showDistanceHint')}
                value={settings.data.show_distance}
                onChange={(on) => void save({ show_distance: on })}
                disabled={offline}
                testID="settings.showDistance"
              />
              <SwitchRow
                label={t('settings.incognito')}
                hint={t(incognitoHeld ? 'settings.incognitoHint' : 'settings.incognitoGold')}
                value={settings.data.incognito}
                onChange={(on) => void save({ incognito: on })}
                disabled={offline || (!incognitoHeld && !settings.data.incognito)}
                testID="settings.incognito"
              />
              {me.data && plan && showsInternationalRow(plan, goldFlow.data) ? (
                <Row
                  label={t('settings.international')}
                  value={noOtherCountries ? t('upgrade.gd2.none') : ''}
                  onPress={open('international')}
                  testID="settings.international"
                />
              ) : null}
            </Section>
            <Section label={t('settings.app')}>
              <Row
                label={t('settings.language')}
                value={nativeNameOf(locale)}
                onPress={() => router.push('/language')}
                testID="settings.language"
              />
              {/* P-1186 (TRX-960): data saver, kept on the server; off while offline (P-1167). */}
              <SwitchRow
                label={t('settings.dataSaver')}
                hint={t('settings.dataSaverHint')}
                value={settings.data.data_saver}
                onChange={(on) => void save({ data_saver: on })}
                disabled={offline}
                testID="settings.dataSaver"
              />
              <View className="min-h-13 flex-row items-center gap-3 px-3.5 py-1.5">
                <Text className="flex-1 font-title">{t('settings.appearance')}</Text>
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel={t('settings.appearance')}
                  className="flex-row rounded bg-surface p-0.5"
                >
                  {THEMES.map((theme) => {
                    const on = settings.data.theme === theme;
                    return (
                      <Pressable
                        key={theme}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: on }}
                        testID={`settings.theme.${theme}`}
                        onPress={() => (on ? undefined : void save({ theme }))}
                        className={`min-h-touch justify-center rounded-sm px-2.5 ${on ? 'border border-border-strong bg-bg' : ''}`}
                      >
                        <Text variant="caption" className={on ? 'font-title text-fg' : 'text-fg-2'}>
                          {t(`settings.theme.${theme}`)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </Section>
            {/* P-1308 (TRX-1082; P-1276, GAP-MOD08-04): more time or no timer for the 1-Minute
                Intro. Either member's choice applies to their intros; the other member is not
                told why. One choice per row, so the labels wrap at large text. */}
            <Section label={t('settings.accessibility')}>
              <View
                accessibilityRole="radiogroup"
                accessibilityLabel={t('settings.introTime')}
                testID="settings.introTime"
              >
                <View className="px-3.5 pb-1 pt-2.5">
                  <Text className="font-title">{t('settings.introTime')}</Text>
                  <Text variant="body-sm" muted>
                    {t('settings.introTimeHint')}
                  </Text>
                </View>
                {INTRO_TIMES.map((time) => {
                  const on = settings.data.intro_time === time;
                  return (
                    <Pressable
                      key={time}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: on, disabled: offline }}
                      disabled={offline}
                      testID={`settings.introTime.${time}`}
                      onPress={() => (on ? undefined : void save({ intro_time: time }))}
                      className={`min-h-touch flex-row items-center gap-3 px-3.5 py-1.5 ${offline ? 'opacity-40' : ''}`}
                    >
                      <View
                        className={`h-5 w-5 items-center justify-center rounded-full border-2 ${on ? 'border-fg' : 'border-border-strong'}`}
                      >
                        {on ? <View className="h-2.5 w-2.5 rounded-full bg-fg" /> : null}
                      </View>
                      <Text className={`flex-1 ${on ? 'font-title text-fg' : 'text-fg-2'}`}>
                        {t(`settings.introTime.${time}`)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </Section>
          </>
        ) : null}

        {canDelete ? (
          <View className="mt-4.5 overflow-hidden rounded border border-border">
            <Row
              label={t('deletion.row')}
              value=""
              onPress={() => router.push('/account/delete')}
              testID="settings.deleteAccount"
            />
          </View>
        ) : null}

        <View className="mt-6">
          <Button
            label={t('settings.signOut')}
            variant="ghost"
            testID="settings.signOut"
            disabled={busy}
            onPress={() => void signOut()}
          />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const Section = ({ label, children }: { label: string; children: ReactNode }) => (
  <View>
    <Text variant="label" className="mb-2 mt-4.5 text-fg-2">
      {label}
    </Text>
    <View className="overflow-hidden rounded border border-border">{children}</View>
  </View>
);

/** A row with a value; it opens its screen only when one is built (`onPress`). */
const Row = ({
  label,
  value,
  onPress,
  testID,
}: {
  label: string;
  value: string;
  onPress: (() => void) | null;
  testID: string;
}) => {
  const body = (
    <>
      <Text className="flex-1 font-title">{label}</Text>
      <Text variant="body-sm" className="max-w-[55%] text-fg-2" numberOfLines={1}>
        {value}
      </Text>
      {onPress ? (
        <Text className="text-fg-3" accessibilityElementsHidden>
          ›
        </Text>
      ) : null}
    </>
  );
  const style = 'min-h-13 flex-row items-center gap-3 border-b border-border px-3.5 py-1.5';
  return onPress ? (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`${label}: ${value}`}
      onPress={onPress}
      className={style}
      testID={testID}
    >
      {body}
    </Pressable>
  ) : (
    <View accessible accessibilityLabel={`${label}: ${value}`} className={style} testID={testID}>
      {body}
    </View>
  );
};

const SwitchRow = ({
  label,
  hint,
  value,
  onChange,
  disabled = false,
  testID,
}: {
  label: string;
  hint: string;
  value: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  testID: string;
}) => (
  <View className="min-h-13 flex-row items-center gap-3 border-b border-border px-3.5 py-1.5">
    <View className="flex-1">
      <Text className="font-title">{label}</Text>
      <Text variant="caption" muted>
        {hint}
      </Text>
    </View>
    <Switch
      value={value}
      onValueChange={onChange}
      disabled={disabled}
      accessibilityLabel={label}
      testID={testID}
    />
  </View>
);
