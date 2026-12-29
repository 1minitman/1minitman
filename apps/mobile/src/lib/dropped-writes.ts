import { create } from 'zustand';
import type { AppError } from './errors';
import type { DropReason } from './outbox';

/**
 * Queued writes the outbox dropped unsent (P-1013, TRX-789; survey X5). A write the member made
 * offline that the server later refuses for good, or that waited too long, is never dropped in
 * silence: its sender's `onDropped` records it here, and `DroppedNotice` tells the member and puts
 * back what the app showed (the deck's cap, the status chip). Chat and support messages keep their
 * own failed rows (`chat-outbox.ts`, `support.ts`) and are not listed here.
 */
export type DroppedWriteKind = 'reaction' | 'feedback' | 'status';

export interface DroppedWrite {
  /** The outbox item's id. */
  id: string;
  kind: DroppedWriteKind;
  reason: DropReason;
  /** The server's answer for a refusal; null when it expired or failed on the device. */
  error: AppError | null;
}

interface DroppedWritesState {
  dropped: DroppedWrite[];
  /**
   * P-1184 (TRX-958): how many queued changes a sign-out deleted unsent (`flushBeforeSignOut`).
   * Only a count: it outlives the sign-out, so it names no member and nothing they wrote.
   */
  unsentAtSignOut: number;
}

export const useDroppedWritesStore = create<DroppedWritesState>()(() => ({
  dropped: [],
  unsentAtSignOut: 0,
}));

/** A sign-out deleted `count` queued changes it could not send. */
export const noteUnsentAtSignOut = (count: number): void =>
  useDroppedWritesStore.setState((state) => ({
    unsentAtSignOut: state.unsentAtSignOut + count,
  }));

/** An `onDropped` for a sender whose writes the member is told about here. */
export const recordDropped =
  (kind: DroppedWriteKind) =>
  (item: { id: string }, reason: DropReason, error: AppError | null): void =>
    useDroppedWritesStore.setState((state) => ({
      dropped: [
        ...state.dropped.filter((other) => other.id !== item.id),
        { id: item.id, kind, reason, error },
      ],
    }));

/** The member has read the notice. */
export const clearDropped = (): void =>
  useDroppedWritesStore.setState({ dropped: [], unsentAtSignOut: 0 });
