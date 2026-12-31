import { Button, Text } from '@1minitman/ui-native';
import { useEffect, useState, type ComponentRef } from 'react';
import { palette } from '@1minitman/tokens';
import { Modal, Pressable, StyleSheet, View, type Text as NativeText } from 'react-native';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { COACH_TIPS, coachDone, loadCoachDone, saveCoachDone } from '@/lib/sign-up/coach';
import { useSessionStore } from '@/stores/session';
import { useFocusOnMount } from '@/lib/a11y-focus';

/** The board's dim over everything but the spotlight: Ink at 74%. */
const DIM_OPACITY = 0.74;

/**
 * C8 · Welcome to My Specs (M-C8 board, MOD-03-MOB-05): the first-run coach, four tips ("Meet
 * your specs", Like, Somewhat, Pass), "Skip tips" and Next, then "Start browsing". It shows once,
 * to an active member who has not finished or skipped it (`coach_tips_done_at`), over My Specs. The
 * board spotlights the spec card and each reaction button; D1 draws those (MOD-07), so until it
 * does the coach dims the screen without a spotlight. `name` is the member's nickname when the
 * host has it; without it the overline leaves the name out.
 */
export const FirstRunCoach = ({ name }: { name?: string | null }) => {
  // P-1076: the sheet's heading takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const tap = useHaptic('selection');
  const active = useSessionStore((state) => state.member?.status === 'active');
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(() => !coachDone());
  // The member may have finished the tips on another device: the API's answer closes them. A
  // failed read leaves them open (showing tips twice is harmless; never showing them is not).
  useEffect(() => {
    if (!active || !open) return;
    let live = true;
    loadCoachDone()
      .then((done) => {
        if (live && done) setOpen(false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [active, open]);

  if (!active || !open) return null;
  const tip = COACH_TIPS[index]!;
  const last = index === COACH_TIPS.length - 1;
  const finish = () => {
    setOpen(false);
    // Cached on the device at once; a failed write is asked again on another device only.
    saveCoachDone().catch(() => {});
  };
  const overline = name
    ? fillMessage(t('auth.coach.overline'), {
        name: name.toUpperCase(),
        index: index + 1,
        total: COACH_TIPS.length,
      })
    : fillMessage(t('auth.coach.overlineNoName'), { index: index + 1, total: COACH_TIPS.length });

  return (
    <Modal visible transparent animationType="fade" onRequestClose={finish}>
      <View className="flex-1 justify-end px-4 pb-24" testID="coach">
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: palette.ink, opacity: DIM_OPACITY }]}
          testID="coach.dim"
        />
        <View
          accessibilityViewIsModal
          accessibilityLabel={t('auth.coach.label')}
          className="gap-2 rounded-md bg-bg p-4"
          testID={`coach.tip.${tip.key}`}
        >
          <Text variant="label" muted>
            {overline}
          </Text>
          <Text ref={titleRef} variant="h3" accessibilityRole="header">
            {t(tip.title)}
          </Text>
          <Text variant="body-sm" muted>
            {t(tip.body)}
          </Text>
          <View className="mt-1 flex-row items-center justify-between">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('auth.coach.skip')}
              onPress={() => {
                tap();
                finish();
              }}
              className="min-h-touch justify-center"
              testID="coach.skip"
            >
              <Text variant="body-sm" className="font-title underline">
                {t('auth.coach.skip')}
              </Text>
            </Pressable>
            <Button
              label={t(last ? 'auth.coach.done' : 'auth.coach.next')}
              className="px-5"
              onPress={() => {
                tap();
                if (last) finish();
                else setIndex(index + 1);
              }}
              testID="coach.next"
            />
          </View>
        </View>
      </View>
    </Modal>
  );
};
