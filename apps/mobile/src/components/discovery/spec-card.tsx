import { Text } from '@1minitman/ui-native';
import { Pressable, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import type { ReactionKind, SpecCard } from '@/lib/discovery';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { RemoteImage } from '@/components/remote-image';
import { deckPhoto } from '@/lib/discovery';

/** How far a swipe must travel to count: a deliberate move, not a nudge. */
export const SWIPE_DISTANCE = 120;

/**
 * A spec card on D1 (MOD-07-MOB-01, P-0676): photo, nickname and age, the verified rosette, the
 * distance band as the API words it, shared specs and "Active now". Never a distance number,
 * a place or a last-seen time (rule 15), and nothing consent-gated: the API shapes the card.
 * A horizontal swipe likes (right) or passes (left), but swiping is never the only way: the card
 * carries the actions Like, Somewhat and Pass for screen readers and switch control, and the
 * reaction bar under it has the same buttons. A tap (or the "View profile" action) opens D4.
 */
export const SpecCardView = ({
  card,
  position,
  count,
  disabled,
  onReact,
  onOpen,
}: {
  card: SpecCard;
  /** Its place among the cards shown, from 1. */
  position: number;
  count: number;
  disabled: boolean;
  onReact: (kind: ReactionKind) => void;
  /** Opens the full profile, D4 (P-0678). */
  onOpen: () => void;
}) => {
  // P-1104: the card-sized photo (720 x 960), the size the deck prefetches.
  const cardPhoto = deckPhoto(card);
  const t = useTranslate();
  const swipe = Gesture.Pan()
    .withTestId('deck.swipe')
    .activeOffsetX([-20, 20])
    .enabled(!disabled)
    .runOnJS(true)
    .onEnd((event) => {
      if (event.translationX >= SWIPE_DISTANCE) onReact('like');
      else if (event.translationX <= -SWIPE_DISTANCE) onReact('pass');
    });
  const summary = [
    `${card.nickname}, ${card.age}`,
    card.is_verified ? t('deck.card.verified') : null,
    card.distance_band,
    card.active_now ? t('deck.card.activeNow') : null,
    fillMessage(t('deck.card.position'), { position, count }),
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <GestureDetector gesture={swipe}>
      <Pressable
        testID="deck.card"
        accessible
        accessibilityRole="button"
        accessibilityLabel={summary}
        accessibilityHint={t('deck.card.openHint')}
        onPress={onOpen}
        accessibilityActions={[
          ...(disabled
            ? []
            : (['like', 'somewhat', 'pass'] as const).map((name) => ({
                name,
                label: fillMessage(t(`deck.react.${name}`), { name: card.nickname }),
              }))),
          { name: 'viewProfile', label: t('deck.card.viewProfile') },
        ]}
        onAccessibilityAction={(event) => {
          const action = event.nativeEvent.actionName;
          if (action === 'viewProfile' || action === 'activate') onOpen();
          else onReact(action as ReactionKind);
        }}
        className="overflow-hidden rounded border border-border bg-bg"
      >
        <View className="aspect-[3/4] w-full bg-border">
          {cardPhoto ? (
            <RemoteImage uri={cardPhoto} className="h-full w-full" testID="deck.card.photo" />
          ) : null}
        </View>
        <View className="gap-1 p-3.5">
          <View className="flex-row items-center gap-2">
            <Text variant="h3">{`${card.nickname}, ${card.age}`}</Text>
            {card.is_verified ? (
              <Text className="text-fg-2" testID="deck.card.verified">
                {t('deck.card.verifiedMark')}
              </Text>
            ) : null}
            {card.active_now ? (
              <View className="h-2 w-2 rounded-full bg-success" testID="deck.card.active" />
            ) : null}
          </View>
          {card.distance_band ? (
            <Text variant="body-sm" muted testID="deck.card.distance">
              {card.distance_band}
            </Text>
          ) : null}
          {card.shared_specs.length > 0 ? (
            <View className="mt-1 flex-row flex-wrap gap-1.5" testID="deck.card.shared">
              {card.shared_specs.map((spec) => (
                <Text
                  key={spec}
                  variant="caption"
                  className="rounded-sm border border-border px-1.5"
                >
                  {spec}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </Pressable>
    </GestureDetector>
  );
};
