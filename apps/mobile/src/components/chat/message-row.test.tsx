import { fireEvent, render, screen } from '@testing-library/react-native';
import { MessageRow } from '@/components/chat/message-row';
import type { Message } from '@/lib/thread';
import { OTHER, msg } from '@/lib/thread.test-support';

// P-1274 (survey P-1264 G1): a received voice note's Play button and a photo's load button are
// controls a screen reader can reach. A screen reader treats an `accessible` element as one item
// and does not go inside it, so the proof is that no ancestor of the control is `accessible`.
// The message actions stay on the bubble's summary, and a sighted long press still opens them.
jest.mock('expo-audio', () => ({
  useAudioPlayer: () => ({ play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(async () => {}) }),
  useAudioPlayerStatus: () => ({ playing: false }),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));

const attachment = (url: string, durationMs: number | null = null) => ({
  id: '0190f0f0-0000-7000-8000-0000000aa0f1',
  media_id: '0190f0f0-0000-7000-8000-0000000bb0f1',
  position: 0,
  url,
  url_expires_at: null,
  duration_ms: durationMs,
});
const VOICE = msg(3, OTHER, {
  kind: 'voice',
  body: null,
  attachments: [attachment('https://m.example.test/n.m4a', 4_200)],
});
const PHOTO = msg(4, OTHER, {
  kind: 'image',
  body: 'At the beach',
  attachments: [attachment('https://media.example.test/a.jpg')],
});

const onActions = jest.fn();
const show = async (message: Message, dataSaver = false) =>
  render(
    <MessageRow
      message={message}
      mine={false}
      senderName="Amaka"
      time="12:00"
      quoted={null}
      seen={false}
      me={null}
      onActions={onActions}
      dataSaver={dataSaver}
    />,
  );

/** The nearest ancestor a screen reader reads as one item, which would hide `el` inside it. */
const accessibleAncestor = (el: ReturnType<typeof screen.getByRole>) => {
  for (let at = el.parent; at; at = at.parent) if (at.props?.accessible === true) return at;
  return null;
};

beforeEach(() => onActions.mockReset());

describe('MessageRow media controls for screen readers (P-1274, G1)', () => {
  it("a received voice note's Play button is its own button, not inside an accessible item", async () => {
    await show(VOICE);
    const play = screen.getByRole('button', { name: "Play Amaka's voice note" });
    expect(accessibleAncestor(play)).toBeNull();
  });

  it("a photo's load button (data saver) is its own button, not inside an accessible item", async () => {
    await show(PHOTO, true);
    const load = screen.getByRole('button', { name: 'Photo 1 of 1 from Amaka, Tap to load' });
    expect(accessibleAncestor(load)).toBeNull();
  });

  it('the media bubble keeps its summary and the message actions; the text is not read twice', async () => {
    await show(PHOTO);
    const summary = screen.getByLabelText('Amaka, 12:00, Photo: At the beach');
    expect(summary.props.accessibilityHint).toBe('Opens reply, copy and reactions');
    expect(summary.props.accessibilityActions).toEqual([
      { name: 'longpress', label: 'Message actions' },
    ]);
    await fireEvent(summary, 'accessibilityAction', { nativeEvent: { actionName: 'longpress' } });
    expect(onActions).toHaveBeenCalledWith(PHOTO);
    // The caption is in the summary, so the bubble's own text is hidden from the reader.
    expect(screen.queryByText('At the beach')).toBeNull();
    expect(screen.getByText('At the beach', { includeHiddenElements: true })).toBeTruthy();
  });

  it('a sighted long press anywhere on the media bubble still opens the actions', async () => {
    await show(VOICE);
    await fireEvent(screen.getByTestId(`chat.msg.${VOICE.id}`), 'longPress');
    expect(onActions).toHaveBeenCalledWith(VOICE);
  });

  it('a text message is still one item with the message actions', async () => {
    const text = msg(5, OTHER);
    await show(text);
    const bubble = screen.getByLabelText('Amaka, 12:00, Message 5');
    expect(bubble.props.accessible).toBe(true);
    expect(bubble.props.accessibilityActions).toEqual([
      { name: 'longpress', label: 'Message actions' },
    ]);
    await fireEvent(bubble, 'longPress');
    expect(onActions).toHaveBeenCalledWith(text);
  });
});
