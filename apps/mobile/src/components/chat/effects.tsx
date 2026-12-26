import type { MessageKey } from '@1minitman/i18n';
import { Button, Text, useReduceMotion, useThemeColor } from '@1minitman/ui-native';
import { useEffect } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { isAnimatedRef, type AnimatedRef, type MessageEffect } from '@/lib/effects';

/** How long one effect plays; it then removes itself. */
export const EFFECT_MS = 1400;

/**
 * An effect's name: its catalogue label (`label_key`, `fx.<key>` for the seeded ones), else "Effect"
 * for a row added later whose label the app does not have yet.
 */
export const effectName = (
  t: ReturnType<typeof useTranslate>,
  effect: { key: string; label_key?: string },
) => messageOr(t, (effect.label_key ?? `fx.${effect.key}`) as MessageKey, 'chat.effect.generic');

/**
 * The effects tray (P-0836): the effects the member may send, one to pick for the next message,
 * and "No effect". Shown only with `chat.message_effects`; rows above the member's role are left
 * out (no lock, no upsell).
 */
export const EffectTray = ({
  effects,
  selected,
  onSelect,
}: {
  effects: readonly MessageEffect[];
  selected: string | null;
  onSelect: (key: string | null) => void;
}) => {
  const t = useTranslate();
  return (
    <View
      className="flex-row flex-wrap gap-2"
      accessibilityRole="radiogroup"
      testID="chat.effects.tray"
    >
      {effects.map((effect) => (
        <Pressable
          key={effect.key}
          accessibilityRole="radio"
          accessibilityState={{ checked: selected === effect.key }}
          className={`min-h-12 justify-center rounded-full px-3 ${
            selected === effect.key ? 'bg-inverse-bg' : 'border border-border-strong'
          }`}
          onPress={() => onSelect(selected === effect.key ? null : effect.key)}
          testID={`chat.effect.pick.${effect.key}`}
        >
          <Text className={selected === effect.key ? 'text-inverse-fg' : undefined}>
            {effectName(t, effect)}
          </Text>
        </Pressable>
      ))}
      <Button
        label={t('chat.effect.none')}
        variant="ghost"
        testID="chat.effect.none"
        onPress={() => onSelect(null)}
      />
    </View>
  );
};

/** The tag every effect message carries, so it reads (and shows, with reduced motion) as such. */
export const EffectTag = ({ name, testID }: { name: string; testID: string }) => {
  const t = useTranslate();
  return (
    <Text variant="caption" muted testID={testID}>
      {fillMessage(t('chat.effect.tag'), { name })}
    </Text>
  );
};

const PIECES = Array.from({ length: 10 }, (_, index) => index);

/** One moving piece of an effect: from where it starts to where it ends, fading out. */
const Piece = ({
  progress,
  index,
  kind,
  color,
}: {
  progress: { value: number };
  index: number;
  kind: AnimatedRef;
  color: string;
}) => {
  const column = (index - PIECES.length / 2) * 28;
  const style = useAnimatedStyle(() => {
    const p = progress.value;
    if (kind === 'lottie/confetti') {
      return {
        opacity: 1 - p,
        transform: [
          { translateX: column + Math.sin(p * 6 + index) * 12 },
          { translateY: -120 + p * 260 },
          { rotate: `${p * 360 * (index % 2 ? 1 : -1)}deg` },
        ],
      };
    }
    // Hearts rise.
    return {
      opacity: 1 - p,
      transform: [
        { translateX: column },
        { translateY: 80 - p * (160 + index * 8) },
        { scale: 0.6 + p * 0.6 },
      ],
    };
  });
  return kind === 'lottie/confetti' ? (
    <Animated.View style={[styles.piece, { backgroundColor: color }, style]} />
  ) : (
    <Animated.Text style={[styles.heart, { color }, style]}>♥</Animated.Text>
  );
};

/**
 * One effect played once over the thread (P-0836), drawn on the device in the theme's own colours:
 * confetti falling, hearts rising, a wink's pop, a spotlight opening. It is decoration, hidden from
 * screen readers (the tag says it). With reduced motion, or for a ref the app does not draw, it does
 * not play at all and calls `onDone` straight away.
 */
export const EffectPlayer = ({
  animationRef,
  onDone,
}: {
  animationRef: string;
  onDone: () => void;
}) => {
  const still = useReduceMotion();
  const color = useThemeColor('fg');
  const ring = useThemeColor('border');
  const progress = useSharedValue(0);
  const drawn = !still && isAnimatedRef(animationRef);

  useEffect(() => {
    if (!drawn) {
      onDone();
      return;
    }
    progress.value = withTiming(1, { duration: EFFECT_MS }, (finished) => {
      if (finished) runOnJS(onDone)();
    });
  }, [drawn, onDone, progress]);

  const pop = useAnimatedStyle(() => ({
    opacity: 1 - progress.value,
    transform: [
      {
        scale:
          animationRef === 'lottie/spotlight'
            ? 0.2 + progress.value * 3
            : 0.5 + Math.sin(progress.value * Math.PI),
      },
    ],
  }));

  if (!drawn) return null;
  const kind = animationRef as AnimatedRef;
  return (
    <View
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      className="items-center justify-center"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={`chat.effect.playing.${kind.slice('lottie/'.length)}`}
    >
      {kind === 'lottie/confetti' || kind === 'lottie/hearts'
        ? PIECES.map((index) => (
            <Piece key={index} progress={progress} index={index} kind={kind} color={color} />
          ))
        : null}
      {kind === 'lottie/wink' ? (
        <Animated.Text style={[styles.wink, { color }, pop]}>;)</Animated.Text>
      ) : null}
      {kind === 'lottie/spotlight' ? (
        <Animated.View style={[styles.spot, { borderColor: ring }, pop]} />
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  piece: { position: 'absolute', width: 8, height: 12, borderRadius: 2 },
  heart: { position: 'absolute', fontSize: 24 },
  wink: { fontSize: 64, fontWeight: '600' },
  spot: { width: 160, height: 160, borderRadius: 80, borderWidth: 6 },
});
