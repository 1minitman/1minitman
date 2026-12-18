import { Text } from '@1minitman/ui-native';
import { useState } from 'react';
import { Image, Pressable, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useTranslate } from '@/lib/i18n';
import { slotBadge, type SlotKind } from '@/lib/profile';
import type { Me } from '@/lib/settings';

type MediaSlot = Me['media'][number];

const COLUMNS = 3;
const MOVES = ['moveEarlier', 'moveLater'] as const;
const TILE_W = 104;
const TILE_H = 138;
const GAP = 8;

/**
 * PM1's slots of one kind (MOD-04-MOB-01b, P-0664): each filled slot with its badge, then empty
 * slots up to the plan's cap. A long press lifts a slot and dragging drops it on another place
 * in the same kind; the main photo is pinned first and does not lift. Tapping a filled slot opens
 * its PM2 sheet (P-0670); an empty slot opens nothing until the picker lands (P-0668). A screen
 * reader moves a slot with its "Move earlier" and "Move later" actions instead of the drag.
 */
export const SlotGrid = ({
  kind,
  slots,
  cap,
  disabled,
  onMove,
  onOpen,
}: {
  kind: SlotKind;
  slots: readonly MediaSlot[];
  cap: number | null;
  disabled: boolean;
  onMove: (from: number, to: number) => void;
  /** Opens a filled slot's PM2 sheet. */
  onOpen: (index: number) => void;
}) => {
  const t = useTranslate();
  const [lifted, setLifted] = useState<number | null>(null);
  const empty = Math.max(0, (cap ?? slots.length) - slots.length);

  const drag = (index: number) =>
    Gesture.Pan()
      .withTestId(`pm1.drag.${kind}.${index}`)
      .activateAfterLongPress(300)
      .enabled(!disabled)
      .runOnJS(true)
      .onStart(() => setLifted(index))
      .onEnd((event) => {
        const columns = Math.round(event.translationX / (TILE_W + GAP));
        const rows = Math.round(event.translationY / (TILE_H + GAP));
        onMove(index, index + rows * COLUMNS + columns);
      })
      .onFinalize(() => setLifted(null));

  return (
    <View className="flex-row flex-wrap" style={{ gap: GAP }} testID={`pm1.${kind}s`}>
      {slots.map((slot, index) => {
        const badge = slotBadge(slot);
        const pinned = slot.is_main && index === 0;
        // A screen reader cannot drag: the same move as two actions on each movable slot.
        const actions =
          pinned || disabled ? [] : MOVES.map((name) => ({ name, label: t(`pm1.${name}`) }));
        const tile = (
          <Pressable
            key={slot.media_id}
            accessibilityRole="button"
            onPress={() => onOpen(index)}
            testID={`pm1.slot.${kind}.${index}`}
            accessibilityActions={actions}
            onAccessibilityAction={(event) =>
              onMove(index, index + (event.nativeEvent.actionName === 'moveEarlier' ? -1 : 1))
            }
            accessibilityLabel={fillLabel(
              t(`pm1.${kind}`),
              index + 1,
              badge ? t(`pm1.badge.${badge}`) : null,
            )}
            className="overflow-hidden rounded-sm border border-border bg-border"
            style={{ width: TILE_W, height: TILE_H, opacity: lifted === index ? 0.6 : 1 }}
          >
            {slot.url ? (
              <Image source={{ uri: slot.url }} style={{ width: TILE_W, height: TILE_H }} />
            ) : null}
            {badge ? (
              <View
                className={`absolute left-1 top-1 rounded-sm px-1.5 ${badge === 'rejected' ? 'bg-error' : 'bg-inverse-bg'}`}
                testID={`pm1.badge.${kind}.${index}`}
              >
                <Text variant="caption" className="text-inverse-fg">
                  {t(`pm1.badge.${badge}`)}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
        return pinned ? (
          tile
        ) : (
          <GestureDetector key={slot.media_id} gesture={drag(index)}>
            {tile}
          </GestureDetector>
        );
      })}
      {Array.from({ length: empty }, (_, index) => (
        <View
          key={`empty-${index}`}
          testID={`pm1.empty.${kind}.${index}`}
          className="items-center justify-center rounded-sm border border-dashed border-border-strong"
          style={{ width: TILE_W, height: TILE_H }}
        >
          <Text muted accessibilityLabel={t(`pm1.empty.${kind}`)}>
            +
          </Text>
        </View>
      ))}
    </View>
  );
};

const fillLabel = (kind: string, position: number, badge: string | null) =>
  [`${kind} ${position}`, badge].filter(Boolean).join(', ');
