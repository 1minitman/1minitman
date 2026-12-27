import { Text } from '@1minitman/ui-native';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useTranslate } from '@/lib/i18n';
import { slotBadge, type SlotKind } from '@/lib/profile';
import type { Me } from '@/lib/settings';
import { RemoteImage } from '@/components/remote-image';

type MediaSlot = Me['media'][number];

const COLUMNS = 3;
const MOVES = ['moveEarlier', 'moveLater'] as const;
const TILE_W = 104;
const TILE_H = 138;
const GAP = 8;
/** The badge's widest: the tile less its 4 px inset on each side. */
export const BADGE_MAX_W = TILE_W - 8;

/**
 * PM1's slots of one kind (MOD-04-MOB-01b, P-0664): each filled slot with its badge, then empty
 * slots up to the plan's cap. A long press lifts a slot and dragging drops it on another place
 * in the same kind; the main photo is pinned first and does not lift. Tapping a filled slot opens
 * its PM2 sheet (P-0670); tapping an empty slot adds a photo or clip from the library (P-0668). A screen
 * reader moves a slot with its "Move earlier" and "Move later" actions instead of the drag.
 */
export const SlotGrid = ({
  kind,
  slots,
  cap,
  disabled,
  onMove,
  onOpen,
  onAdd,
}: {
  kind: SlotKind;
  slots: readonly MediaSlot[];
  cap: number | null;
  disabled: boolean;
  onMove: (from: number, to: number) => void;
  /** Opens a filled slot's PM2 sheet. */
  onOpen: (index: number) => void;
  /** Adds a file of this kind (P-0668); empty slots are inert while `disabled`. */
  onAdd: () => void;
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
              <RemoteImage uri={slot.url} style={{ width: TILE_W, height: TILE_H }} />
            ) : null}
            {badge ? (
              <View
                className={`absolute left-1 top-1 rounded-sm px-1.5 ${badge === 'rejected' || badge === 'failed' ? 'bg-error' : 'bg-inverse-bg'}`}
                // P-1075 (P-1081 M-19): never wider than the tile; a longer label (French, larger
                // text) wraps inside it instead of running off.
                style={{ maxWidth: BADGE_MAX_W }}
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
        <Pressable
          key={`empty-${index}`}
          testID={`pm1.empty.${kind}.${index}`}
          accessibilityRole="button"
          accessibilityLabel={t(`pm1.add.${kind}`)}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={onAdd}
          className="items-center justify-center rounded-sm border border-dashed border-border-strong"
          style={{ width: TILE_W, height: TILE_H, opacity: disabled ? 0.5 : 1 }}
        >
          <Text muted importantForAccessibility="no">
            +
          </Text>
        </Pressable>
      ))}
    </View>
  );
};

const fillLabel = (kind: string, position: number, badge: string | null) =>
  [`${kind} ${position}`, badge].filter(Boolean).join(', ');
