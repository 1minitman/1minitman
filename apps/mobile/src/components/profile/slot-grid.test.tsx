import { render, screen } from '@testing-library/react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SlotGrid } from '@/components/profile/slot-grid';
import type { Me } from '@/lib/settings';

// P-1054 (TRX-830, M4): PM1's grid shows an upload processing gave up on as failed, never as an
// endless CHECKING.

type Slot = Me['media'][number];
const slot = (position: number, extra: Partial<Slot> = {}): Slot => ({
  media_id: `0190f0f0-0000-7000-8000-00000000000${position}`,
  kind: 'photo',
  position,
  is_main: false,
  status: 'active',
  face_match: 'match',
  moderation_status: 'approved',
  hidden_reason: null,
  url: null,
  url_expires_at: null,
  ...extra,
});

test('a failed upload is a failed tile; one still processing is checking', async () => {
  await render(
    <GestureHandlerRootView>
      <SlotGrid
        kind="photo"
        slots={[
          slot(1, { status: 'failed', face_match: 'pending', moderation_status: 'pending' }),
          slot(2, { status: 'processing', face_match: 'pending', moderation_status: 'pending' }),
        ]}
        cap={3}
        disabled={false}
        onMove={jest.fn()}
        onOpen={jest.fn()}
        onAdd={jest.fn()}
      />
    </GestureHandlerRootView>,
  );
  expect(screen.getByTestId('pm1.badge.photo.0')).toHaveTextContent("Couldn't process");
  expect(screen.getByTestId('pm1.slot.photo.0')).toHaveProp(
    'accessibilityLabel',
    "Photo 1, Couldn't process",
  );
  expect(screen.getByTestId('pm1.badge.photo.1')).toHaveTextContent('CHECKING');
});
