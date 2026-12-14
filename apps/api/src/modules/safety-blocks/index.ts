// MOD-09-API-03 (P-0484, TRX-277): blocks (H4, H5), on migration 0099 and MOD-08's close path.
import { createCursorCodec } from '../../platform/pagination/cursor';

export { blockView, pageOf, REMATCH_HOURS, setting, UNDO_SECONDS } from './domain/blocks';
export { createBlockService, type BlockService, type BlockServiceDeps } from './application/blocks';
export type {
  AnnounceClosed,
  BlockOutcome,
  BlockPhotoSigner,
  BlockStore,
  UnblockOutcome,
} from './application/ports';
export { postgresBlockStore } from './infrastructure/block-store';
export { mountBlockRoutes, type BlockRoutesDeps } from './http/block-routes';

/** The blocked list's cursor: its own list name, so another list's cursor is refused. */
export const blockedListCodec = () =>
  createCursorCodec({ list: 'member.blocked', sort: 'created_at:desc', kind: 'timestamp' });
