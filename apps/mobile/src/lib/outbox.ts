import { z } from 'zod';
import { create } from 'zustand';
import { toAppError, type AppError } from './errors';
import { uuidv7 } from './id';
import { reportError } from './sentry';
import { defineKey, kv, type Kv } from './storage/kv';

/**
 * The offline outbox (ES5; Technical Reference 4.2; 1MM-STD-03 section 9.3): small actions a
 * member takes with no connection are kept on the device and sent, in order and once, when the
 * connection is back. Reactions, reads and status changes only. A message is never queued: it
 * shows as failed (ES6) so the member stays in control.
 *
 * This file is the primitive. It knows no endpoint: the module that owns a kind of action
 * registers how to send it (reactions: MOD-07; reads: MOD-08; status changes: owner not named in
 * the sources, GAP-MOD00-59).
 *
 * What an item may hold is set by 1MM-STD-12 section 3.1: the kind, target ids and the action,
 * the client-made id and a time. Never message text or another member's details.
 */

/**
 * An unsent item is dropped after this long (1MM-STD-12 section 3.1, a recommendation).
 * GAP-MOD00-59: this moves to a public config key once `GET /v1/config` exists.
 */
export const OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const PayloadSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);
export type OutboxPayload = z.infer<typeof PayloadSchema>;

const ItemSchema = z.object({
  /** Made on the device and sent with the action, so sending it twice changes nothing. */
  id: z.uuid(),
  kind: z.string().min(1),
  payload: PayloadSchema,
  queuedAt: z.number(),
});
export type OutboxItem = z.infer<typeof ItemSchema>;

export const OUTBOX_KEY = defineKey('outbox.v1', z.array(ItemSchema), []);

export interface OutboxSender {
  /** Sends one item. Must pass `item.id` to the server as the client id. Throws on failure. */
  send: (item: OutboxItem) => Promise<void>;
  /** The server refused the item for good and it was dropped: refresh what the member sees. */
  onRejected?: (item: OutboxItem, error: AppError) => void;
  /** Counted in "N reactions sent": something the member did and expects to hear about. */
  visible?: boolean;
}

export interface FlushResult {
  sent: number;
  /** Of `sent`, the items whose sender is marked `visible`. */
  visibleSent: number;
  /** Refused by the server, too old, or of a kind this build cannot send. */
  dropped: number;
  /** Still queued, because the connection or the session failed part-way. */
  left: number;
}

/**
 * The server answered, in its own words, that it will not take this item however often it is
 * sent (1MM-STD-13 section 3). An answer that is not the server's (a gateway's error page, a
 * fault in the sender) is never read as a refusal: the item stays.
 */
const isFinal = (error: AppError) =>
  error.status !== null &&
  error.status >= 400 &&
  error.status < 500 &&
  error.reason !== 'bad_response' &&
  (error.retry === 'never' || error.retry === 'fix' || error.retry === 'upgrade');

interface OutboxDeps {
  storage: Kv;
  now?: () => number;
  newId?: () => string;
  report?: (error: unknown) => void;
  onChange?: (items: readonly OutboxItem[]) => void;
}

export const createOutbox = ({
  storage,
  now = Date.now,
  newId = uuidv7,
  report = reportError,
  onChange = () => {},
}: OutboxDeps) => {
  const senders = new Map<string, OutboxSender>();
  let running: Promise<FlushResult> | null = null;

  const read = () => storage.get(OUTBOX_KEY);
  const write = (items: OutboxItem[]) => {
    storage.set(OUTBOX_KEY, items);
    onChange(items);
  };
  /** Removes the item just handled, whatever was queued behind it in the meantime. */
  const remove = (id: string) => write(read().filter((item) => item.id !== id));

  const run = async (): Promise<FlushResult> => {
    const result: FlushResult = { sent: 0, visibleSent: 0, dropped: 0, left: 0 };
    for (;;) {
      const item = read()[0];
      if (item === undefined) break;

      const sender = senders.get(item.kind);
      if (now() - item.queuedAt > OUTBOX_MAX_AGE_MS) {
        remove(item.id);
        result.dropped += 1;
        continue;
      }
      if (sender === undefined) {
        // Written by a build that knew a kind this one does not: it can never be sent from here.
        remove(item.id);
        result.dropped += 1;
        report(new Error(`Outbox item of unknown kind "${item.kind}" dropped`));
        continue;
      }

      try {
        await sender.send(item);
      } catch (thrown) {
        const error = toAppError(thrown);
        if (!isFinal(error)) {
          // No connection, a busy server, an ended session: keep the item and the order.
          if (error.reason === 'bad_response') report(thrown);
          break;
        }
        remove(item.id);
        result.dropped += 1;
        sender.onRejected?.(item, error);
        continue;
      }
      remove(item.id);
      result.sent += 1;
      if (sender.visible === true) result.visibleSent += 1;
    }
    result.left = read().length;
    return result;
  };

  return {
    /** Called once by the module that owns `kind`. Returns the function that removes it. */
    registerSender(kind: string, sender: OutboxSender): () => void {
      senders.set(kind, sender);
      return () => {
        if (senders.get(kind) === sender) senders.delete(kind);
      };
    },

    /**
     * Keeps an action for later. Returns the item, whose `id` the caller also uses for its
     * optimistic update, or null when the device could not save it (storage full): the caller
     * then treats the action as failed instead of pretending it is queued.
     */
    enqueue(kind: string, payload: OutboxPayload): OutboxItem | null {
      const item: OutboxItem = { id: newId(), kind, payload, queuedAt: now() };
      try {
        write([...read(), item]);
      } catch (thrown) {
        report(thrown);
        return null;
      }
      return item;
    },

    /** Sends what is queued, oldest first. A second call while one runs joins the first. */
    flush(): Promise<FlushResult> {
      running ??= run().finally(() => {
        running = null;
      });
      return running;
    },

    pending: (): readonly OutboxItem[] => read(),

    /** Sign-out: nothing of the previous member is sent under the next one's session. */
    clear(): void {
      storage.remove(OUTBOX_KEY);
      onChange([]);
    },
  };
};

export type Outbox = ReturnType<typeof createOutbox>;

interface OutboxState {
  /** How many actions wait to be sent. Screens show it ("2 reactions are waiting to send"). */
  pending: number;
}

export const useOutboxStore = create<OutboxState>()(() => ({
  pending: kv.get(OUTBOX_KEY).length,
}));

/** The app's outbox, on the app's one store. */
export const outbox = createOutbox({
  storage: kv,
  onChange: (items) => useOutboxStore.setState({ pending: items.length }),
});
