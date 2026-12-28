import { z } from 'zod';
import { create } from 'zustand';
import { toAppError, type AppError, waitEndsAt } from './errors';
import { uuidv7 } from './id';
import { useNetworkStore } from './network';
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

/**
 * The most items kept. Past it a new action is not queued and its caller shows it as failed, so
 * a phone that stays offline cannot fill its storage; the oldest is never dropped to make room.
 * Decided by the coordinator (GAP-MOD00-59 (h)); moves to a public config key with the expiry.
 */
export const OUTBOX_MAX_ITEMS = 200;

/**
 * How often one item may fail in a way that is about the item, not the connection (the sender
 * threw a fault, or the answer was not the API's), before it is dropped so it cannot hold up
 * everything queued behind it. Decided by the coordinator (GAP-MOD00-59 (h)); moves to a public
 * config key with the expiry.
 */
export const OUTBOX_MAX_FAULTS = 3;

/**
 * P-1013 (TRX-789): how long an item the server rate-limited (429) waits when the answer names no
 * `Retry-After`. No source gives a time; it is the longest of the request policy's waits.
 */
export const OUTBOX_RATE_LIMIT_WAIT_MS = 30_000;

/**
 * P-1166 (TRX-940): how long an item waits after a 4xx that says "try again soon" (`backoff`:
 * `idempotency_in_progress`, `media_not_ready`, …). Each such answer also counts towards
 * OUTBOX_MAX_FAULTS, so it is never retried forever, except `idempotency_in_progress` (P-1168): the
 * server is still handling this very item, so it is sent again later with the same id and never
 * counted; OUTBOX_MAX_AGE_MS still bounds it.
 */
export const OUTBOX_RETRY_LATER_MS = 30_000;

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
  /** The member who took the action, so it is never sent under another member's session. */
  member: z.string().min(1),
  /** Times it failed in a way that is about the item itself (see OUTBOX_MAX_FAULTS). */
  faults: z.number().int().min(0),
  /**
   * P-1013 (TRX-789): not sent before this time (ms), set when the server rate-limited it. Until
   * then the run passes over it, and over the later items of its kind so their order holds.
   */
  notBefore: z.number().optional(),
});
export type OutboxItem = z.infer<typeof ItemSchema>;

/**
 * Stored as a list of anything and read item by item, so one item this build cannot read costs
 * that item, not the whole queue.
 */
export const OUTBOX_KEY = defineKey('outbox.v1', z.array(z.unknown()), []);

/** Why an item left the queue without being sent. */
export type DropReason =
  /**
   * The API answered that it will never take it, or (P-1166) that what it acted on has changed
   * since (a `refresh` answer: 412, 409 `deletion_state`, …), so sending it again cannot work.
   * `error` is that answer; the owner puts back what the member sees.
   */
  | 'refused'
  /** Older than OUTBOX_MAX_AGE_MS. */
  | 'expired'
  /** Failed OUTBOX_MAX_FAULTS times for a reason of its own. `error` is the last failure. */
  | 'faulty'
  /** Queued by a member who is not the one signed in now. */
  | 'other_member';

export interface OutboxSender {
  /** Sends one item. Must pass `item.id` to the server as the client id. Throws on failure. */
  send: (item: OutboxItem) => Promise<void>;
  /**
   * The item was dropped unsent: put back what the member sees (the optimistic update). Not
   * called for `other_member`, whose screens are gone.
   */
  onDropped?: (item: OutboxItem, reason: DropReason, error: AppError | null) => void;
  /** Counted in "N reactions sent": something the member did and expects to hear about. */
  visible?: boolean;
}

export interface FlushResult {
  sent: number;
  /** Of `sent`, the items whose sender is marked `visible`. */
  visibleSent: number;
  /** Refused by the server, too old, faulty or another member's. */
  dropped: number;
  /**
   * Still queued: the connection or the session failed part-way, or the item at the front is of
   * a kind that has no sender yet.
   */
  left: number;
  /**
   * P-1013 (TRX-789): the earliest time a rate-limited item may be sent again, or null. Whoever
   * started the run, the app sends again then (`reconnect.ts`).
   */
  retryAt: number | null;
}

/**
 * The server answered, in its own words, that it will not take this item however often it is
 * sent (1MM-STD-13 section 3). An answer that is not the server's (a gateway's error page, a
 * fault in the sender) is never read as a refusal: the item stays.
 */
const fromServer4xx = (error: AppError) =>
  error.status !== null &&
  error.status >= 400 &&
  error.status < 500 &&
  error.reason !== 'bad_response';
const isFinal = (error: AppError) =>
  fromServer4xx(error) &&
  (error.retry === 'never' ||
    error.retry === 'fix' ||
    error.retry === 'upgrade' ||
    // P-1166: the state changed under the item; the owner's screen reads it afresh.
    error.retry === 'refresh');
/**
 * P-1166: the session, not the item. The API client has already renewed the token and tried once
 * (`signedFetch`); a 401 or an `auth` answer after that, or the client's own "no session left"
 * (401 `session_expired`, never sent), means nothing can be sent as this member now. The item is
 * kept and not counted; a new access token starts the next run (`reconnect.ts`), and sign-out
 * clears the queue.
 */
const isSessionGone = (error: AppError) =>
  error.status === 401 || (fromServer4xx(error) && error.retry === 'auth');

interface OutboxDeps {
  storage: Kv;
  now?: () => number;
  newId?: () => string;
  report?: (error: unknown) => void;
  /**
   * Told on every change: what is queued, and how many of those wait to be sent. An item whose
   * kind has no sender is held, not waiting: it is in `items` and not in the count.
   */
  onChange?: (items: readonly OutboxItem[], waiting: number) => void;
  /**
   * Whether the phone is known to be online. Asked only before a send the outbox starts by
   * itself (a sender registered, the member became known); a send someone asks for is theirs to
   * judge. Without it the outbox takes the phone to be online.
   */
  online?: () => boolean;
}

/**
 * Told after every run. `selfStarted` is true when the outbox started the run by itself, so the
 * listener knows nobody else is looking after what that run left behind.
 */
export type RunListener = (result: FlushResult, selfStarted: boolean) => void;

export const createOutbox = ({
  storage,
  now = Date.now,
  newId = uuidv7,
  report = reportError,
  onChange = () => {},
  online = () => true,
}: OutboxDeps) => {
  const senders = new Map<string, OutboxSender>();
  const listeners = new Set<RunListener>();
  /** The run under way while `active`; otherwise the last one, which nobody is given. */
  let running: Promise<FlushResult> = Promise.resolve({
    sent: 0,
    visibleSent: 0,
    dropped: 0,
    left: 0,
    retryAt: null,
  });
  /**
   * True from before a run's first step to its last. It is set before the run's body starts,
   * so a send asked for from inside the run (a sender's `onDropped`, a change listener) joins
   * it and never starts a second run beside it. It ends in the same step as the run's loop, so
   * a send asked for after a run has stopped never joins that run and inherits its result.
   */
  let active = false;
  /** The outbox's own record of what it sent that the member is told about (see `visibleSent`). */
  let visibleTotal = 0;

  /**
   * The member signed in now. Null means "not known yet" (every launch starts so, until the
   * auth module, MOD-03, says who it is): nothing is sent, nothing is dropped and nothing new
   * is queued. Only a known member who differs from an item's stamp gets that item deleted.
   */
  let member: string | null = null;

  /**
   * What the member is told is waiting leaves out held items (GAP-MOD00-79): nothing can send
   * them yet, and a kind this build never learns would otherwise show as waiting for seven days.
   */
  const waitingIn = (items: readonly OutboxItem[]) =>
    items.filter((item) => senders.has(item.kind)).length;
  const write = (items: OutboxItem[]) => {
    storage.set(OUTBOX_KEY, items);
    onChange(items, waitingIn(items));
  };
  const read = (): OutboxItem[] => {
    const stored = storage.get(OUTBOX_KEY);
    const items: OutboxItem[] = [];
    for (const entry of stored) {
      const parsed = ItemSchema.safeParse(entry);
      if (parsed.success) items.push(parsed.data);
    }
    if (items.length !== stored.length) {
      // Damaged, or written in another shape: that item is lost, and it is said, not hidden.
      report(new Error(`Outbox: ${stored.length - items.length} unreadable item(s) dropped`));
      write(items);
    }
    return items;
  };
  /** Removes the item just handled, whatever was queued behind it in the meantime. */
  const remove = (id: string) => write(read().filter((item) => item.id !== id));
  const update = (next: OutboxItem) =>
    write(read().map((item) => (item.id === next.id ? next : item)));

  const run = async (selfStarted: boolean): Promise<FlushResult> => {
    const result: FlushResult = { sent: 0, visibleSent: 0, dropped: 0, left: 0, retryAt: null };
    /** Items passed over in this run (rate-limited, or behind one of their kind). */
    const passed = new Set<string>();
    /** Kinds with an item passed over: their later items wait too, so their order holds. */
    const heldKinds = new Set<string>();
    const passOver = (item: OutboxItem, until: number) => {
      passed.add(item.id);
      heldKinds.add(item.kind);
      result.retryAt = result.retryAt === null ? until : Math.min(result.retryAt, until);
    };
    // No step may come between the loop's end and `active = false`: see `active`.
    try {
      // Whose queue this is is not known yet: leave it exactly as it is.
      for (; member !== null;) {
        const item = read().find((queued) => !passed.has(queued.id));
        if (item === undefined) break;

        const sender = senders.get(item.kind);
        const drop = (reason: DropReason, error: AppError | null = null) => {
          remove(item.id);
          result.dropped += 1;
          if (reason !== 'other_member') sender?.onDropped?.(item, reason, error);
        };

        if (item.member !== member) {
          drop('other_member');
          continue;
        }
        if (now() - item.queuedAt > OUTBOX_MAX_AGE_MS) {
          // With no sender there is nobody to tell, so it is said here: nothing leaves unseen.
          if (sender === undefined) {
            report(new Error(`Outbox item of kind "${item.kind}" expired with no sender`));
          }
          drop('expired');
          continue;
        }
        // P-1013 (TRX-789): a rate-limited item, or one queued behind it, waits without holding up
        // the other kinds (a support message no longer stalls a reaction).
        if (item.notBefore !== undefined && item.notBefore > now()) {
          passOver(item, item.notBefore);
          continue;
        }
        if (heldKinds.has(item.kind)) {
          passed.add(item.id);
          continue;
        }
        if (sender === undefined) {
          // Nobody has registered for this kind yet. The module that owns it may register a
          // moment after the app starts, so the item is kept and the run stops here, which also
          // keeps the order behind it. A kind this build never learns leaves by the age limit.
          break;
        }

        try {
          await sender.send(item);
        } catch (thrown) {
          const error = toAppError(thrown);
          // P-1166 (TRX-940): every 4xx is about this item or the session, so one refused item
          // never holds up the rest of the run.
          if (isSessionGone(error)) break;
          if (isFinal(error)) {
            drop('refused', error);
            continue;
          }
          if (error.status === 429 || (fromServer4xx(error) && error.retry === 'after')) {
            // The answer's Retry-After (P-1012) or `until` (423 `locked`, 409 `cooldown`), or the
            // outbox's own wait when it gives none. Only this item and its kind wait.
            const at = now();
            const until = waitEndsAt(error, at);
            const notBefore = until !== null && until > at ? until : at + OUTBOX_RATE_LIMIT_WAIT_MS;
            update({ ...item, notBefore });
            passOver(item, notBefore);
            continue;
          }
          if (error.reason === 'idempotency_in_progress') {
            // P-1168 (TRX-942): the server is still handling this item's first send (the same
            // client id or key). Dropping it would lose a write that may yet land, so it is sent
            // again later with the same id, never counted; the seven-day expiry still bounds it.
            const notBefore = now() + OUTBOX_RETRY_LATER_MS;
            update({ ...item, notBefore });
            passOver(item, notBefore);
            continue;
          }
          if (fromServer4xx(error) && error.retry === 'backoff') {
            // "Try again soon" (409 `media_not_ready`, …). This item waits; it counts as a fault
            // so it cannot come back forever.
            if (item.faults + 1 >= OUTBOX_MAX_FAULTS) {
              drop('faulty', error);
              continue;
            }
            const notBefore = now() + OUTBOX_RETRY_LATER_MS;
            update({ ...item, faults: item.faults + 1, notBefore });
            passOver(item, notBefore);
            continue;
          }
          if (error.reason !== 'bad_response') break; // No connection, a busy server, an ended session.
          report(thrown);
          // An error page from a gateway or proxy (a 5xx with no problem document) says the
          // service is down, not that this item is wrong: kept, never counted.
          if (error.status !== null && error.status >= 500) break;
          // A fault in the sender, or an unreadable answer that is not a server fault: it may be
          // about this item for good, so it is counted. Kept and the run stopped for now; dropped
          // once it has failed too often to keep the rest waiting.
          if (item.faults + 1 >= OUTBOX_MAX_FAULTS) {
            drop('faulty', error);
            continue;
          }
          update({ ...item, faults: item.faults + 1 });
          break;
        }
        remove(item.id);
        result.sent += 1;
        if (sender.visible === true) {
          result.visibleSent += 1;
          visibleTotal += 1;
        }
      }

      result.left = read().length;
    } finally {
      active = false;
    }
    for (const listener of listeners) {
      // A listener that throws does not turn a run that worked into one that failed.
      try {
        listener(result, selfStarted);
      } catch (thrown) {
        report(thrown);
      }
    }
    return result;
  };

  /** Starts a run, or joins the one under way. */
  const start = (selfStarted: boolean): Promise<FlushResult> => {
    if (active) return running;
    active = true;
    // `running` is in place before the run's first step, for whoever asks from inside it.
    let settle!: (run: Promise<FlushResult>) => void;
    running = new Promise<FlushResult>((resolve) => {
      settle = resolve;
    });
    // A run that ends in its first stretch may have a listener that starts the next run: the
    // caller is given this run, not that one.
    const mine = running;
    settle(run(selfStarted));
    return mine;
  };

  /**
   * A send the outbox starts by itself, because something changed that lets queued items go: a
   * sender registered for a kind that had items held, or the member became known. Not while the
   * phone is known to be offline or nobody is known to be signed in: nothing would be sent, and
   * the reconnect watcher sends when the connection or the session arrives. Nobody awaits this
   * send, so a failure of the device's storage is reported here.
   */
  const sendBySelf = () => {
    if (member === null || !online()) return;
    start(true).catch(report);
  };

  /**
   * The senders changed, so what counts as waiting did too. With `kind`, a sender for it was
   * just registered: if items of that kind were held, a send starts now instead of waiting for
   * the next reason the reconnect watcher finds (GAP-MOD00-79). The device's storage failing
   * here is reported; registering a sender never throws because of it.
   */
  const sendersChanged = (kind?: string) => {
    try {
      const queued = read();
      onChange(queued, waitingIn(queued));
      if (kind !== undefined && queued.some((item) => item.kind === kind)) sendBySelf();
    } catch (thrown) {
      report(thrown);
    }
  };

  return {
    /**
     * Called once by the module that owns `kind`. Items of that kind kept from before are sent
     * at once. Returns the function that removes the sender.
     */
    registerSender(kind: string, sender: OutboxSender): () => void {
      senders.set(kind, sender);
      sendersChanged(kind);
      return () => {
        if (senders.get(kind) !== sender) return;
        senders.delete(kind);
        sendersChanged();
      };
    },

    /**
     * Keeps an action for later. Returns the item, whose `id` the caller also uses for its
     * optimistic update, or null when it was not kept (the device could not save it, the queue
     * is full, or nobody is known to be signed in): the caller then treats the action as failed instead of pretending it is
     * queued. `id` is given when the action was already tried once with that client id (a
     * reaction sent online whose answer was lost): the replay then carries the same id, so the
     * server's replay check keeps it to one action (P-0676).
     */
    enqueue(kind: string, payload: OutboxPayload, id: string = newId()): OutboxItem | null {
      // No known member, no queue: the action would have nobody to be sent as.
      if (member === null) return null;
      const item: OutboxItem = { id, kind, payload, queuedAt: now(), member, faults: 0 };
      try {
        const queued = read();
        if (queued.length >= OUTBOX_MAX_ITEMS) return null;
        write([...queued, item]);
      } catch (thrown) {
        report(thrown);
        return null;
      }
      return item;
    },

    /** Sends what is queued, oldest first. A second call while one runs joins the first. */
    flush: (): Promise<FlushResult> => start(false),

    /**
     * How many items the member is told about (`visible` senders) this outbox has sent since the
     * app started, whoever started the send. The one record of it: the "Back online" banner
     * shows the difference between two readings (GAP-MOD00-80).
     */
    visibleSent: (): number => visibleTotal,

    /** Tells `listener` the result of every run from now on. Returns the function that stops it. */
    onRun(listener: RunListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Takes one item out unsent, when the member deletes it (ES6, P-0883). True when it was still
     * queued. One already on its way in a run may still arrive: the server's replay check then
     * keeps it to one.
     */
    discard(id: string): boolean {
      const queued = read();
      if (!queued.some((item) => item.id === id)) return false;
      write(queued.filter((item) => item.id !== id));
      return true;
    },

    /** Everything queued, held items included. */
    pending: (): readonly OutboxItem[] => read(),

    /** How many wait to be sent: what is queued, less the items whose kind has no sender. */
    waiting: (): number => waitingIn(read()),

    /**
     * Says who is signed in (the auth module, MOD-03, at sign-in and when a session is
     * restored), or null when that is not known. Once a member is known, anything queued by
     * someone else is deleted at once: it must never be sent under this member's session, even
     * if the last sign-out did not finish (a crash, a session that ended on its own). With
     * null nothing is deleted: the queue waits for whoever turns out to be signed in.
     */
    setMember(id: string | null): void {
      member = id;
      if (id === null) return;
      const queued = read();
      const own = queued.filter((item) => item.member === id);
      if (own.length !== queued.length) write(own);
      // Whoever said who is signed in may do so after the session token arrived, when the
      // reconnect watcher has already tried and found nobody to send as (GAP-MOD00-80).
      if (own.length > 0) sendBySelf();
    },

    /** Sign-out: nothing of the previous member is sent under the next one's session. */
    clear(): void {
      member = null;
      storage.remove(OUTBOX_KEY);
      onChange([], 0);
    },
  };
};

export type Outbox = ReturnType<typeof createOutbox>;

interface OutboxState {
  /**
   * How many actions wait to be sent. Screens show it ("2 reactions are waiting to send"). An
   * item whose kind has no sender yet is not counted (GAP-MOD00-79).
   */
  pending: number;
}

export const useOutboxStore = create<OutboxState>()(() => ({
  pending: 0,
}));

/** The app's outbox, on the app's one store. */
export const outbox = createOutbox({
  storage: kv,
  onChange: (_items, waiting) => useOutboxStore.setState({ pending: waiting }),
  online: () => useNetworkStore.getState().online === true,
});
useOutboxStore.setState({ pending: outbox.waiting() });
