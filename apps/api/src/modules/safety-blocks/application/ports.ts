import type {
  BlockedListCursor,
  BlockedMemberRow,
  BlockMemberInput,
  ClosedConversation,
  UnblockMemberInput,
  UnblockVia,
} from '@1minitman/db';

// Ports of the block routes (MOD-09-API-03, P-0484).

export type BlockOutcome =
  | {
      ok: true;
      blockId: string;
      undoUntil: string;
      created: boolean;
      /** Conversations this block closed for good (none inside the undo window: only hidden). */
      closed: ClosedConversation[];
    }
  | { ok: false; refusal: 'self' | 'not_found' | 'invalid' };

export type UnblockOutcome =
  | {
      ok: true;
      changed: boolean;
      via: UnblockVia;
      /** Conversations the unblock's finalize closed (an unblock from the list after the window). */
      closed: ClosedConversation[];
      /**
       * P-1365: the pair's dates that finalize cancelled (0366's `meetup_pair_cancelled_now()`, in
       * the same transaction); none for an Undo.
       */
      cancelledMeetups: string[];
    }
  | { ok: false; refusal: 'not_found' | 'invalid' };

export interface BlockStore {
  /** block_member() and, in the same member transaction, closeConversation() for each one. */
  block(input: BlockMemberInput): Promise<BlockOutcome>;
  /** unblock_member() and, for an Undo, unhideConversation() for each, in one transaction. */
  unblock(input: UnblockMemberInput): Promise<UnblockOutcome>;
  list(input: {
    actorId: string;
    cursor: BlockedListCursor | null;
    limit: number;
  }): Promise<BlockedMemberRow[]>;
}

/** A signed GET of a processed rendition (P-0407's variant signer, the member audience). */
export interface BlockPhotoSigner {
  sign(input: {
    variants: unknown;
    userId: string;
    mediaId: string;
    audience: 'member';
  }): Promise<{ url: string; expires_at: string } | null>;
}

/** `conversation.closed` frames for what was closed for good (MOD-08's announceClosed). */
export type AnnounceClosed = (
  conversation: ClosedConversation,
  reason: 'blocked',
  actorId: string,
) => Promise<void>;
