import { Button, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import {
  INVISIBLE_ENTITLEMENT,
  noteLength,
  noteOf,
  PRESENCES,
  saveStatus,
  STATUS_NOTE_MAX,
  type Presence,
} from '@/lib/status';
import { UpsellButton } from '@/components/upsell/upsell-button';
import { planUpsell } from '@/lib/upsell';

/**
 * D2 status (MOD-07-MOB-04, P-0716; plan §7): a sheet with a radio per presence and the optional
 * note (≤ 40 code points). Invisible is locked without `presence.invisible` (Gold), with "Get
 * Gold" to D15 (P-1436). Auto-away is the socket heartbeat's, so it has no line here
 * (GAP-MOD07-42). Saved online at once (refusals shown here), or queued offline.
 */
export default function Status() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const select = useHaptic('selection');
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const [presence, setPresence] = useState<Presence | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosen: Presence = presence ?? me.data?.presence_pref ?? 'online';
  const note = draft ?? me.data?.status_note ?? '';
  const invisibleOn = entitlements.data?.entitlements[INVISIBLE_ENTITLEMENT] === true;
  const tooLong = noteLength(note.trim()) > STATUS_NOTE_MAX;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await saveStatus(chosen, noteOf(note));
      await queryClient.invalidateQueries({ queryKey: ME_KEY });
      router.back();
    } catch (thrown) {
      // The note's contact-detail filter (422, field `note`) and Invisible without Gold (403).
      const failure = toAppError(thrown);
      const field = failure.fields.find((entry) => entry.path === 'note');
      setError(
        field
          ? fillMessage(t(`error.field.${field.code}`), {
              label: t('status.note'),
              max: STATUS_NOTE_MAX,
            })
          : errorText(t, failure),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeAreaView edges={['bottom']} className="flex-1 bg-bg" testID="screen.D2">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="px-4 pt-4"
          keyboardShouldPersistTaps="handled"
        >
          <Text variant="h3" accessibilityRole="header">
            {t('status.title')}
          </Text>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={t('status.title')}
            className="mt-4"
          >
            {PRESENCES.map((value) => {
              const locked = value === 'invisible' && !invisibleOn;
              const on = value === chosen;
              return (
                <Pressable
                  key={value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on, disabled: locked }}
                  disabled={locked}
                  onPress={() => {
                    if (on) return;
                    select();
                    setPresence(value);
                  }}
                  className={`min-h-touch flex-row items-center justify-between border-b border-border py-2 ${locked ? 'opacity-60' : ''}`}
                  testID={`status.presence.${value}`}
                >
                  <View>
                    <Text>{t(`status.presence.${value}`)}</Text>
                    {locked ? (
                      <Text variant="caption" muted testID="status.invisible.locked">
                        {t('status.invisible.locked')}
                      </Text>
                    ) : null}
                  </View>
                  <View
                    className={`h-5 w-5 rounded-full border-2 border-fg ${on ? 'bg-fg' : ''}`}
                    importantForAccessibility="no"
                  />
                </Pressable>
              );
            })}
          </View>
          {/* P-1436: Invisible comes with Gold; the lock offers it (D15, Gold picked). */}
          {entitlements.data && !invisibleOn ? (
            <View className="mt-3">
              <UpsellButton upsell={planUpsell('gold')} testID="status.invisible.upsell" />
            </View>
          ) : null}
          <View className="mt-4 gap-1">
            <TextField
              label={t('status.note')}
              value={note}
              onChangeText={(text) => setDraft(text)}
              placeholder={t('status.note.placeholder')}
              hint={fillMessage(t('status.note.count'), {
                count: noteLength(note.trim()),
                max: STATUS_NOTE_MAX,
              })}
              error={
                tooLong
                  ? fillMessage(t('error.field.too_long'), {
                      label: t('status.note'),
                      max: STATUS_NOTE_MAX,
                    })
                  : null
              }
              testID="status.note"
            />
          </View>
          {error ? <ErrorText testID="status.error">{error}</ErrorText> : null}
          <View className="mt-6">
            <Button
              label={t('status.save')}
              onPress={() => void save()}
              disabled={saving || tooLong || !me.data}
              testID="status.save"
            />
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
