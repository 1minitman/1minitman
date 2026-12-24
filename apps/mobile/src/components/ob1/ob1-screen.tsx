import type { MessageKey } from '@1minitman/i18n';
import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, Platform, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { retryDelayMs, statusLinkOf, windowTime, type Ob1State } from '@/lib/version-gate';

type Translate = ReturnType<typeof useTranslate>;

/** The wording of a key the config names (release notes, a maintenance message), if known. */
const known = (t: Translate, key: string | null): string | null =>
  key ? ((t(key as MessageKey) as string | undefined) ?? null) : null;

const Frame = ({ testID, children }: { testID: string; children: React.ReactNode }) => {
  const t = useTranslate();
  const fg = useThemeColor('fg');
  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID={testID}>
      <View className="flex-1 items-center justify-center gap-6">
        <View accessible accessibilityRole="image" accessibilityLabel={t('brand.name')}>
          <PairMark height={48} color={fg} />
        </View>
        <View className="w-full max-w-[360px] gap-3">{children}</View>
      </View>
    </SafeAreaView>
  );
};

const UpdateDetails = ({
  update,
}: {
  update: Extract<Ob1State, { update: unknown }>['update'];
}) => {
  const t = useTranslate();
  const notes = known(t, update.release_notes_key);
  return (
    <>
      {update.download_mb !== null ? (
        <Text variant="body-sm" muted className="text-center" testID="ob1.download">
          {fillMessage(t('ob1.download'), { mb: Math.round(update.download_mb) })}
        </Text>
      ) : null}
      {notes ? (
        <View className="gap-1" testID="ob1.notes">
          <Text variant="title">{t('ob1.whatsNew')}</Text>
          <Text variant="body-sm">{notes}</Text>
        </View>
      ) : null}
    </>
  );
};

/** The store button, when the config names the store (GAP-MOD02-147 otherwise). */
const StoreButton = ({
  url,
  variant,
}: {
  url: string | null;
  variant?: 'primary' | 'secondary';
}) => {
  const t = useTranslate();
  if (!url) return null;
  return (
    <Button
      label={t('ob1.update')}
      variant={variant}
      onPress={() => void Linking.openURL(url).catch(() => undefined)}
      testID="ob1.update"
    />
  );
};

/** OB1 Required: no way past; shown again on every launch until the version is supported. */
export const UpdateRequired = ({
  update,
}: {
  update: Extract<Ob1State, { kind: 'required' }>['update'];
}) => {
  const t = useTranslate();
  return (
    <Frame testID="screen.OB1.required">
      <Text variant="h2" accessibilityRole="header" className="text-center">
        {t('ob1.required.title')}
      </Text>
      <Text className="text-center">
        {update.store_url ? t('ob1.required.body') : t('ob1.required.noStore')}
      </Text>
      <UpdateDetails update={update} />
      <StoreButton url={update.store_url} />
    </Frame>
  );
};

/** OB1 for a system too old for the new version (TRX-132): nothing to press. */
export const OsUnsupported = ({
  update,
}: {
  update: Extract<Ob1State, { kind: 'os_unsupported' }>['update'];
}) => {
  const t = useTranslate();
  const system = update.min_os_version
    ? fillMessage(t(Platform.OS === 'android' ? 'ob1.os.android' : 'ob1.os.ios'), {
        version: update.min_os_version,
      })
    : null;
  return (
    <Frame testID="screen.OB1.os">
      <Text variant="h2" accessibilityRole="header" className="text-center">
        {t('ob1.os.title')}
      </Text>
      {system ? (
        <Text className="text-center" testID="ob1.os.body">
          {fillMessage(t('ob1.os.body'), { system })}
        </Text>
      ) : null}
    </Frame>
  );
};

/** OB1 Recommended: offered at launch; "Not now" snoozes it on this device. */
export const UpdateRecommended = ({
  update,
  onLater,
}: {
  update: Extract<Ob1State, { kind: 'recommended' }>['update'];
  onLater: () => void;
}) => {
  const t = useTranslate();
  return (
    <Frame testID="screen.OB1.recommended">
      <Text variant="h2" accessibilityRole="header" className="text-center">
        {t('ob1.recommended.title')}
      </Text>
      <Text className="text-center">{t('ob1.recommended.body')}</Text>
      <UpdateDetails update={update} />
      <StoreButton url={update.store_url} />
      <Button label={t('ob1.notNow')} variant="ghost" onPress={onLater} testID="ob1.notNow" />
    </Frame>
  );
};

/**
 * OB1 Maintenance: blocking, with checks on their own (2, 4, 8 … then every 60 s) and on "Try
 * again". `check` asks again and says whether the window is over; `onCleared` goes on.
 */
export const Maintenance = ({
  maintenance,
  check,
  onCleared,
}: {
  maintenance: Extract<Ob1State, { kind: 'maintenance' }>['maintenance'];
  check: () => Promise<boolean>;
  onCleared: () => void;
}) => {
  const t = useTranslate();
  const [checks, setChecks] = useState(0);
  const [checking, setChecking] = useState(false);
  const running = useRef(false);
  const link = statusLinkOf(maintenance.status_page_url);

  const run = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    setChecking(true);
    try {
      const over = await check().catch(() => false);
      if (over) {
        onCleared();
        return;
      }
      setChecks((count) => count + 1);
    } finally {
      running.current = false;
      setChecking(false);
    }
  }, [check, onCleared]);

  // The next check on its own, after the backoff for the checks so far.
  useEffect(() => {
    const timer = setTimeout(() => void run(), retryDelayMs(checks));
    return () => clearTimeout(timer);
  }, [checks, run]);

  return (
    <Frame testID="screen.OB1.maintenance">
      <Text variant="h2" accessibilityRole="header" className="text-center">
        {t('maintenance.title')}
      </Text>
      <Text className="text-center" testID="ob1.maintenance.body">
        {known(t, maintenance.message_key) ?? t('ob1.maintenance.body')}
      </Text>
      {maintenance.until ? (
        <Text variant="body-sm" muted className="text-center" testID="ob1.until">
          {fillMessage(t('maintenance.expectedBack'), { time: windowTime(maintenance.until) })}
        </Text>
      ) : null}
      {link ? (
        <Text
          variant="body-sm"
          className="text-center"
          accessibilityRole={link.href ? 'link' : 'text'}
          onPress={
            link.href ? () => void Linking.openURL(link.href!).catch(() => undefined) : undefined
          }
          testID="ob1.status"
        >
          {fillMessage(t('maintenance.statusUpdates'), { host: link.host })}
        </Text>
      ) : null}
      <Text
        variant="body-sm"
        muted
        className="text-center"
        accessibilityLiveRegion="polite"
        testID="ob1.checks"
      >
        {checking
          ? t('maintenance.checking')
          : checks > 0
            ? fillMessage(t('maintenance.stillWorking'), { count: checks })
            : ''}
      </Text>
      <Button
        label={t('common.retry')}
        variant="secondary"
        disabled={checking}
        onPress={() => void run()}
        testID="ob1.retry"
      />
    </Frame>
  );
};

/** A read-only window: the app works and writes are refused; this says so above the screens. */
export const ReadOnlyBanner = () => {
  const t = useTranslate();
  return (
    <View className="bg-surface px-4 py-2" accessibilityRole="summary" testID="ob1.readOnly">
      <Text variant="body-sm" className="text-center">
        {t('ob1.readOnly')}
      </Text>
    </View>
  );
};

/** The blocking OB1 state on screen; `check`/`onCleared` drive the maintenance checks. */
export const Ob1Blocking = ({
  state,
  check,
  onCleared,
}: {
  state: Ob1State;
  check: () => Promise<boolean>;
  onCleared: () => void;
}) => {
  switch (state.kind) {
    case 'required':
      return <UpdateRequired update={state.update} />;
    case 'os_unsupported':
      return <OsUnsupported update={state.update} />;
    case 'maintenance':
      return <Maintenance maintenance={state.maintenance} check={check} onCleared={onCleared} />;
    case 'recommended':
      return null;
  }
};
