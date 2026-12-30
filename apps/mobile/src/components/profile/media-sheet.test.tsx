import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { MediaSheet } from '@/components/profile/media-sheet';
import { AppError } from '@/lib/errors';
import { profileCalls } from '@/lib/profile';
import type { Me } from '@/lib/settings';

// MOD-04-MOB-02c (P-0670): PM2's sheet against a stand-in API.
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: {
    makeMain: jest.fn(),
    remove: jest.fn(),
    restore: jest.fn(),
    requestReview: jest.fn(),
  },
}));

const calls = jest.mocked(profileCalls);
type Slot = Me['media'][number];
const slot = (extra: Partial<Slot> = {}): Slot => ({
  media_id: '0190f0f0-0000-7000-8000-0000000000b2',
  kind: 'photo',
  position: 2,
  is_main: false,
  status: 'active',
  face_match: 'match',
  moderation_status: 'approved',
  hidden_reason: null,
  url: 'https://media.example.test/2.webp',
  url_expires_at: '2026-12-18T12:00:00.000Z',
  ...extra,
});
const NEXT = slot({ media_id: '0190f0f0-0000-7000-8000-0000000000b3', position: 3 });
const handlers = () => ({ onChanged: jest.fn(), onDeleted: jest.fn(), onClose: jest.fn() });
const open = async (shown: Slot, more: Partial<Parameters<typeof MediaSheet>[0]> = {}) => {
  const on = handlers();
  await render(
    <MediaSheet
      slot={shown}
      position={shown.position}
      nextPhoto={NEXT}
      disabled={false}
      {...on}
      {...more}
    />,
  );
  return on;
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});

describe('PM2 sheet', () => {
  test.each<[Partial<Slot>, string]>([
    [{ face_match: 'match' }, 'Verified as you.'],
    [
      { face_match: 'not_required' },
      "Not yet verified. It's checked against your face once you verify.",
    ],
    [{ face_match: 'no_match' }, "This doesn't look like you, so it isn't shown."],
    [{ face_match: 'manual_review' }, 'Review requested. Someone on our team will look at it.'],
    [{ status: 'processing' }, 'Checking this photo. It shows once the check is done.'],
    [{ moderation_status: 'rejected' }, "Not approved, so it isn't shown."],
  ])('the status says where the file stands (%o)', async (extra, text) => {
    await open(slot(extra));
    expect(screen.getByTestId('pm2.status')).toHaveTextContent(text);
  });

  // P-1054 (TRX-830, M4): processing gave up; the member is told so and can delete it.
  test('a failed upload says it could not be processed, never checking, and can be deleted', async () => {
    await open(slot({ status: 'failed', face_match: 'pending', moderation_status: 'pending' }));
    expect(screen.getByTestId('pm2.status')).toHaveTextContent(
      "We couldn't process this file, so it isn't shown. Delete it and add another one.",
    );
    expect(screen.queryByTestId('pm2.makeMain')).toBeNull();
    expect(screen.getByTestId('pm2.delete')).toBeOnTheScreen();
  });

  test('a shown photo can become the main one; the API answer is read again and the sheet closes', async () => {
    calls.makeMain.mockResolvedValue([]);
    const on = await open(slot());
    expect(screen.getByText('Photo 2')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('pm2.makeMain'));
    await waitFor(() => expect(calls.makeMain).toHaveBeenCalledWith(slot().media_id));
    expect(on.onChanged).toHaveBeenCalled();
    expect(on.onClose).toHaveBeenCalled();
  });

  test.each<Partial<Slot>>([
    { is_main: true },
    { status: 'processing' },
    { moderation_status: 'rejected' },
    { kind: 'clip' },
  ])('no "make main" for %o', async (extra) => {
    await open(slot(extra));
    expect(screen.queryByTestId('pm2.makeMain')).toBeNull();
  });

  test('a mismatch can be sent for review once; others have no review action', async () => {
    calls.requestReview.mockResolvedValue();
    const on = await open(slot({ face_match: 'no_match' }));
    await fireEvent.press(screen.getByTestId('pm2.review'));
    await waitFor(() => expect(calls.requestReview).toHaveBeenCalledWith(slot().media_id));
    expect(on.onChanged).toHaveBeenCalled();
  });

  test('a review already asked for has no review action', async () => {
    await open(slot({ face_match: 'manual_review' }));
    expect(screen.queryByTestId('pm2.review')).toBeNull();
  });

  test('deleting hands over the undo time and closes', async () => {
    calls.remove.mockResolvedValue('2026-12-18T10:00:10.000Z');
    const on = await open(slot());
    await fireEvent.press(screen.getByTestId('pm2.delete'));
    await waitFor(() =>
      expect(on.onDeleted).toHaveBeenCalledWith(slot(), '2026-12-18T10:00:10.000Z'),
    );
    expect(on.onClose).toHaveBeenCalled();
  });

  test('the main photo is not deleted: it explains, and offers the next photo as main', async () => {
    calls.makeMain.mockResolvedValue([]);
    const on = await open(slot({ is_main: true, position: 1 }));
    await fireEvent.press(screen.getByTestId('pm2.delete'));
    expect(calls.remove).not.toHaveBeenCalled();
    expect(screen.getByTestId('pm2.mainExplain')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('pm2.makeNextMain'));
    await waitFor(() => expect(calls.makeMain).toHaveBeenCalledWith(NEXT.media_id));
    expect(on.onChanged).toHaveBeenCalled();
  });

  test('with no other photo the explanation stands alone', async () => {
    await open(slot({ is_main: true }), { nextPhoto: null });
    await fireEvent.press(screen.getByTestId('pm2.delete'));
    expect(screen.getByTestId('pm2.mainExplain')).toBeOnTheScreen();
    expect(screen.queryByTestId('pm2.makeNextMain')).toBeNull();
  });

  test('a refusal is shown in the sheet', async () => {
    calls.remove.mockRejectedValue(
      new AppError({
        reason: 'main_photo_required',
        status: 409,
        requestId: 'req-1',
        retry: 'never',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    const on = await open(slot());
    await fireEvent.press(screen.getByTestId('pm2.delete'));
    expect(await screen.findByTestId('pm2.error')).toBeOnTheScreen();
    expect(on.onClose).not.toHaveBeenCalled();
  });

  test('offline the actions are off; close and the backdrop close it', async () => {
    const on = await open(slot(), { disabled: true });
    expect(screen.getByTestId('pm2.makeMain').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    expect(screen.getByTestId('pm2.delete').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    await fireEvent.press(screen.getByTestId('pm2.close'));
    await fireEvent.press(screen.getByTestId('pm2.backdrop'));
    expect(on.onClose).toHaveBeenCalledTimes(2);
  });

  test('P-1274 (G5): the backdrop is a Close button to a screen reader, like the other sheets', async () => {
    const on = await open(slot());
    const closers = screen.getAllByRole('button', { name: 'Close' });
    expect(closers.map((el) => el.props.testID)).toEqual(['pm2.backdrop', 'pm2.close']);
    await fireEvent.press(closers[0]!);
    expect(on.onClose).toHaveBeenCalledTimes(1);
  });
});
