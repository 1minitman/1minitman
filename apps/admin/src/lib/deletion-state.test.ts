import { describe, expect, it } from 'vitest';
import { deletionStateOf, deletionView } from './deletion-state';

// P-1417 (TRX-1192): an executed deletion is complete only when no storage object is left
// (P-1406), and a row the console does not understand is never called complete.
describe('deletionStateOf', () => {
  it('names the states the API sends before execution', () => {
    expect(deletionStateOf({ status: 'scheduled', objects_pending: 0 })).toBe('scheduled');
    expect(deletionStateOf({ status: 'cancelled', objects_pending: 0 })).toBe('cancelled');
    expect(deletionStateOf({ status: 'failed', objects_pending: 3 })).toBe('failed');
  });

  it('an executed deletion with objects left is erasing; at 0 it is complete', () => {
    expect(deletionStateOf({ status: 'executed', objects_pending: 2 })).toBe('erasing');
    expect(deletionStateOf({ status: 'executed', objects_pending: 1 })).toBe('erasing');
    expect(deletionStateOf({ status: 'executed', objects_pending: 0 })).toBe('complete');
  });

  it('an executed row without a usable count, or an unknown status, is not understood', () => {
    for (const objects_pending of [undefined, null, -1, 1.5, '0']) {
      expect(deletionStateOf({ status: 'executed', objects_pending })).toBeNull();
    }
    expect(deletionStateOf({ status: 'purged', objects_pending: 0 })).toBeNull();
    expect(deletionStateOf({ status: undefined })).toBeNull();
  });
});

describe('deletionView', () => {
  it('labels each state, with the count while erasing', () => {
    expect(deletionView({ status: 'scheduled', objects_pending: 0 })).toEqual({
      state: 'scheduled',
      tone: 'neutral',
      form: 'dashed',
      label: 'Scheduled',
    });
    expect(deletionView({ status: 'cancelled', objects_pending: 0 })).toMatchObject({
      tone: 'neutral',
      form: 'soft',
      label: 'Cancelled',
    });
    expect(deletionView({ status: 'failed', objects_pending: 0 })).toMatchObject({
      tone: 'error',
      label: 'Failed',
    });
    expect(deletionView({ status: 'executed', objects_pending: 4 })).toMatchObject({
      state: 'erasing',
      tone: 'warning',
      label: 'Rows erased, files still to delete: 4',
    });
    expect(deletionView({ status: 'executed', objects_pending: 0 })).toMatchObject({
      state: 'complete',
      tone: 'success',
      label: 'Deleted',
    });
  });

  it('a row not understood shows its status as sent, in a neutral badge, never "Deleted"', () => {
    expect(deletionView({ status: 'executed' })).toEqual({
      state: null,
      tone: 'neutral',
      form: 'outline',
      label: 'executed',
    });
    expect(deletionView({ status: 'purged', objects_pending: 0 }).label).toBe('purged');
    expect(deletionView({ status: 7 }).label).toBe('—');
  });
});
