import { fireEvent, render, screen } from '@testing-library/react-native';
import { clientError } from '@/lib/errors';
import type { UploadState } from '@/lib/media-upload';
import { UploadStatus } from './upload-status';

// P-1185 (TRX-959): an upload under way can be stopped from its row.
describe('UploadStatus Cancel', () => {
  it.each<[string, UploadState]>([
    ['preparing', { phase: 'preparing' }],
    ['uploading', { phase: 'uploading', progress: 0.4 }],
    ['finishing', { phase: 'finishing' }],
  ])('%s: Cancel shows and stops it', async (_name, state) => {
    const onCancel = jest.fn();
    await render(<UploadStatus state={state} onDismiss={jest.fn()} onCancel={onCancel} />);
    await fireEvent.press(screen.getByTestId('pm1.upload.cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('done, failed, or no way to cancel given: no Cancel', async () => {
    const states: UploadState[] = [
      { phase: 'done', asset: {} as never },
      { phase: 'failed', error: clientError('no_connection') },
    ];
    for (const state of states) {
      const { unmount } = await render(
        <UploadStatus state={state} onDismiss={jest.fn()} onCancel={jest.fn()} />,
      );
      expect(screen.queryByTestId('pm1.upload.cancel')).toBeNull();
      await unmount();
    }
    await render(
      <UploadStatus state={{ phase: 'uploading', progress: 0 }} onDismiss={jest.fn()} />,
    );
    expect(screen.queryByTestId('pm1.upload.cancel')).toBeNull();
  });
});
