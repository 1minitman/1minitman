import { Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { MediaSheet } from '@/components/profile/media-sheet';
import { SlotGrid } from '@/components/profile/slot-grid';
import { UploadStatus } from '@/components/profile/upload-status';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import {
  checkingInterval,
  dayOf,
  ENTITLEMENTS_KEY,
  moveSlot,
  orderOf,
  profileCalls,
  slotCap,
  slotsOf,
  type SlotKind,
} from '@/lib/profile';
import { ME_KEY, settingsCalls, type Me } from '@/lib/settings';
import { useMediaUpload } from '@/lib/use-media-upload';
import { usePreferencesStore } from '@/stores/preferences';
import { UndoToast } from '@/components/undo-toast';
import { UpsellButton } from '@/components/upsell/upsell-button';
import { nextPlanUpsell } from '@/lib/upsell';

/**
 * PM1 Edit profile (MOD-04-MOB-01b, P-0664): the photo and clip slots up to the plan's caps,
 * with MAIN, CHECKING and rejected badges, reordered by a long-press drag within each kind (the
 * main photo stays first) through `PATCH /v1/me/media/order`; a refusal puts the order back. The
 * rows show the nickname with its next change date, the intention and the prompts answered.
 * The nickname and intention rows open PM3 (P-0665). Rows and slots whose screen is not built yet
 * (PM2, PM8) are display-only: no chevron, no
 * press feedback, no button role. A verified member's Lifestyle and Career rows open P1 and P2
 * (P-0924), noted "Premium" while it is not held; the premium sections' own display stays hidden (GAP-MOD07-35, under
 * GAP-MOD04-45). A full plan offers the next one up (D15, P-1436). Offline, nothing moves.
 */
export default function EditProfile() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const locale = usePreferencesStore((state) => state.locale);
  // While a file is being checked there is no event when it ends (GAP-MOD04-01): read again,
  // from every 3 s growing to 30 s, for 5 minutes at most (P-0670).
  const checkingSince = useRef<number | null>(null);
  const me = useQuery({
    queryKey: ME_KEY,
    queryFn: settingsCalls.me,
    refetchInterval: (query) => {
      const now = Date.now();
      const next = checkingInterval(query.state.data?.media ?? [], checkingSince.current, now);
      checkingSince.current = next === false ? null : (checkingSince.current ?? now);
      return next;
    },
  });
  const adding = useMediaUpload(() => void queryClient.invalidateQueries({ queryKey: ME_KEY }));
  const [open, setOpen] = useState<{ kind: SlotKind; index: number } | null>(null);
  const [deleted, setDeleted] = useState<{ kind: SlotKind; undoUntil: string; id: string } | null>(
    null,
  );
  // The Undo bar goes when its window closes (the shared UndoToast, P-0754).
  const clearDeleted = useCallback(() => setDeleted(null), []);
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const media = me.data?.media ?? [];
  const photos = slotsOf(media, 'photo');
  const clips = slotsOf(media, 'clip');

  const move = async (kind: SlotKind, from: number, to: number) => {
    const before = me.data;
    const moved = moveSlot(kind === 'photo' ? photos : clips, from, to);
    if (!before || !moved || saving) return;
    const next = kind === 'photo' ? orderOf(moved, clips) : orderOf(photos, moved);
    setFailure(null);
    setSaving(true);
    // Shown at once; the API's answer replaces it, a refusal puts the old order back.
    const shown = (slots: Me['media']) =>
      next.map((id, index) => ({
        ...slots.find((slot) => slot.media_id === id)!,
        position: index + 1,
      }));
    queryClient.setQueryData<Me>(ME_KEY, { ...before, media: shown(before.media) });
    try {
      const answered = await profileCalls.reorder(next);
      queryClient.setQueryData<Me>(ME_KEY, (now) => ({ ...(now ?? before), media: answered }));
    } catch (thrown) {
      queryClient.setQueryData<Me>(ME_KEY, (now) => ({ ...(now ?? before), media: before.media }));
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setSaving(false);
    }
  };

  const sheetSlot = open ? ((open.kind === 'photo' ? photos : clips)[open.index] ?? null) : null;
  // The photo that becomes main if the main one is to go: the next one that is shown.
  const nextPhoto =
    photos.find(
      (slot) => !slot.is_main && slot.status === 'active' && slot.moderation_status !== 'rejected',
    ) ?? null;
  const loadError = me.error ?? entitlements.error;
  const message = failure ?? (loadError ? errorText(t, toAppError(loadError)) : null);
  const profile = me.data?.profile ?? null;
  const ready = me.data && entitlements.data;
  const premiumHeld = entitlements.data?.entitlements['profile.premium_sections'] === true;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.PM1">
      <ScrollView contentContainerClassName="grow px-4 pb-8">
        <AuthHeader onBack={() => router.back()} title={t('pm1.title')} />
        {online === false ? (
          <Text variant="body-sm" muted className="mt-2" testID="pm1.offline">
            {t('pm1.offline')}
          </Text>
        ) : null}
        {message ? (
          <View className="mt-3">
            <ErrorText testID="pm1.error">{message}</ErrorText>
          </View>
        ) : null}

        {!ready ? (
          loadError ? null : (
            <View className="mt-4 gap-2" testID="pm1.loading">
              <Skeleton className="h-36 w-full rounded" />
              <Skeleton className="h-14 w-full rounded" />
            </View>
          )
        ) : (
          <>
            {adding.state ? (
              <UploadStatus
                state={adding.state}
                onDismiss={adding.dismiss}
                onCancel={adding.cancel}
              />
            ) : null}
            <Section label={t('pm1.photos')}>
              <SlotGrid
                kind="photo"
                slots={photos}
                cap={slotCap(entitlements.data!, 'photo')}
                disabled={online === false || saving || adding.busy}
                onMove={(from, to) => void move('photo', from, to)}
                onOpen={(index) => setOpen({ kind: 'photo', index })}
                onAdd={() => void adding.start('photo')}
              />
              <Text variant="caption" muted className="mt-2">
                {t('pm1.reorderHint')}
              </Text>
              {/* P-1436 (GAP-MOD04-45): every photo slot of the plan is used: the next plan up. */}
              {(slotCap(entitlements.data!, 'photo') ?? Infinity) <= photos.length ? (
                <View className="mt-2">
                  <UpsellButton upsell={nextPlanUpsell(entitlements.data!)} testID="pm1.upsell" />
                </View>
              ) : null}
            </Section>
            {(slotCap(entitlements.data!, 'clip') ?? 1) > 0 || clips.length > 0 ? (
              <Section label={t('pm1.clips')}>
                <SlotGrid
                  kind="clip"
                  slots={clips}
                  cap={slotCap(entitlements.data!, 'clip')}
                  disabled={online === false || saving || adding.busy}
                  onMove={(from, to) => void move('clip', from, to)}
                  onOpen={(index) => setOpen({ kind: 'clip', index })}
                  onAdd={() => void adding.start('clip')}
                />
              </Section>
            ) : null}

            {profile ? (
              <Section label={t('pm1.about')}>
                <Row
                  label={t('pm1.nickname')}
                  value={profile.nickname}
                  note={
                    profile.nickname_next_change_at
                      ? fillMessage(t('pm1.nickname.next'), {
                          date: dayOf(profile.nickname_next_change_at, locale),
                        })
                      : null
                  }
                  onPress={() => router.push('/profile/about')}
                  testID="pm1.nickname"
                />
                <Row
                  label={t('pm1.intention')}
                  value={t(`auth.setUp.intention.${profile.intention}`)}
                  onPress={() => router.push('/profile/about')}
                  testID="pm1.intention"
                />
                <Row
                  label={t('pm1.prompts')}
                  value={fillMessage(t('pm1.prompts.count'), { count: me.data!.prompts.count })}
                  // PM8 (P-0799).
                  onPress={() => router.push('/profile/prompts')}
                  testID="pm1.prompts"
                />
                {/* P3 (P-1190): PM1's rows deep-link to P1-P3, as D17 opens P3. */}
                <Row
                  label={t('settings.partnerPreferences')}
                  value=""
                  onPress={() => router.push('/upgrade/preferences')}
                  testID="pm1.partnerPreferences"
                />
                {/* P1 and P2 (P-0924): a verified member's premium sections, shown only while Premium
                    is held (TRX-068), so the note says so below it. */}
                {me.data!.is_verified ? (
                  <>
                    <Row
                      label={t('pm1.lifestyle')}
                      value=""
                      note={premiumHeld ? null : t('pm1.premiumOnly')}
                      onPress={() => router.push('/upgrade/lifestyle?return=pm1')}
                      testID="pm1.lifestyle"
                    />
                    <Row
                      label={t('pm1.career')}
                      value=""
                      note={premiumHeld ? null : t('pm1.premiumOnly')}
                      onPress={() => router.push('/upgrade/career?return=pm1')}
                      testID="pm1.career"
                    />
                  </>
                ) : null}
              </Section>
            ) : null}
          </>
        )}
      </ScrollView>
      {deleted ? (
        <View className="border-t border-border bg-bg px-4 py-3">
          <UndoToast
            message={t(`pm2.deleted.${deleted.kind}`)}
            undoLabel={t('pm2.undo')}
            until={deleted.undoUntil}
            disabled={online === false}
            onUndo={() =>
              void (async () => {
                try {
                  await profileCalls.restore(deleted.id);
                } catch (thrown) {
                  setFailure(errorText(t, toAppError(thrown)));
                }
                setDeleted(null);
                await queryClient.invalidateQueries({ queryKey: ME_KEY });
              })()
            }
            onExpire={clearDeleted}
            testID="pm1.undo"
          />
        </View>
      ) : null}
      {open && sheetSlot ? (
        <MediaSheet
          slot={sheetSlot}
          position={open.index + 1}
          nextPhoto={nextPhoto}
          disabled={online === false}
          onChanged={() => void queryClient.invalidateQueries({ queryKey: ME_KEY })}
          onDeleted={(slot, undoUntil) => {
            setDeleted({ kind: slot.kind, undoUntil, id: slot.media_id });
            void queryClient.invalidateQueries({ queryKey: ME_KEY });
          }}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </SafeAreaView>
  );
}

const Section = ({ label, children }: { label: string; children: ReactNode }) => (
  <View className="mt-5">
    <Text variant="label" className="mb-2 text-fg-2">
      {label}
    </Text>
    {children}
  </View>
);

/**
 * A row. With `onPress` it opens its screen (a button with a chevron); without, its screen is not
 * built yet, so it shows a value and nothing more: no chevron, no press feedback, no button role.
 */
const Row = ({
  label,
  value,
  note = null,
  onPress,
  testID,
}: {
  label: string;
  value: string;
  note?: string | null;
  onPress?: () => void;
  testID: string;
}) => {
  const body = (
    <>
      <View className="flex-row items-center justify-between gap-3">
        <Text className="font-title">{label}</Text>
        <View className="shrink flex-row items-center gap-2">
          <Text muted numberOfLines={1} className="shrink">
            {value}
          </Text>
          {onPress ? (
            <Text className="text-fg-3" accessibilityElementsHidden>
              ›
            </Text>
          ) : null}
        </View>
      </View>
      {note ? (
        <Text variant="caption" muted testID={`${testID}.note`}>
          {note}
        </Text>
      ) : null}
    </>
  );
  const frame = 'min-h-14 justify-center border-b border-border py-2';
  return onPress ? (
    // eslint-disable-next-line 1minitman-a11y/pressable-role-and-label -- `body` above is the row's Text (label, value, note), read as the button's name.
    <Pressable accessibilityRole="button" onPress={onPress} className={frame} testID={testID}>
      {body}
    </Pressable>
  ) : (
    <View className={frame} testID={testID}>
      {body}
    </View>
  );
};
