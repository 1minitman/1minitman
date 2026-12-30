import { fireEvent, render, screen } from '@testing-library/react-native';
import { GroupMessageRow } from '@/components/groups/group-message-row';
import type { GroupMessage } from '@/lib/group-room';
import { OTHER, gmsg } from '@/lib/group-room.test-support';

// P-1274 (survey P-1264 G1): a group message carries no attachments (the `GroupMessage` contract
// has none), so a voice or photo message is a line of text with no Play or load button inside the
// bubble for a screen reader to miss. The bubble stays one item with the message actions; if group
// media is ever drawn, it must follow the 1:1 row (message-row.test.tsx) and these change.
jest.mock('expo-audio', () => ({ useAudioPlayer: jest.fn(), useAudioPlayerStatus: jest.fn() }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));

const onActions = jest.fn();
const show = async (item: GroupMessage) =>
  render(
    <GroupMessageRow
      item={item}
      mine={false}
      senderName="Amaka"
      time="12:00"
      quoted={null}
      onActions={onActions}
    />,
  );

beforeEach(() => onActions.mockReset());

describe('GroupMessageRow for screen readers (P-1274, G1)', () => {
  it.each(['voice', 'image'] as const)(
    'a %s message has no control inside the bubble; the bubble keeps the message actions',
    async (kind) => {
      const item = gmsg(3, OTHER, { kind, body: null });
      await show(item);
      expect(screen.queryAllByRole('button')).toEqual([]);
      const bubble = screen.getByLabelText(
        `Amaka, 12:00, ${kind === 'voice' ? 'Voice note' : 'Photo'}`,
      );
      expect(bubble.props.accessible).toBe(true);
      expect(bubble.props.accessibilityActions).toEqual([
        { name: 'longpress', label: 'Message actions' },
      ]);
      await fireEvent(bubble, 'accessibilityAction', { nativeEvent: { actionName: 'longpress' } });
      await fireEvent(bubble, 'longPress');
      expect(onActions).toHaveBeenCalledTimes(2);
    },
  );
});
