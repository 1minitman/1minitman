import {
  ErrorFrameDataSchema,
  PRESENCE_HEARTBEAT,
  ReadyFrameDataSchema,
  ServerFrameSchema,
  WS_AUTH_FRAME,
  WS_CLOSE_CODES,
  WS_ERROR_FRAME,
  WS_HEARTBEAT_SECONDS,
  WS_READY_FRAME,
  type ServerFrame,
} from '@1minitman/contracts';
import { createEventBus, type EventBus } from './event-bus';

/**
 * The member socket (`/v1/ws`; P-0810, TRX-585; MOD-08's base, ADR-0019). A state machine over
 * injected ports, so it runs in tests on a fake socket and fake timers:
 *
 * - The access token goes in the first frame, never in the URL; `ready` opens it, and a heartbeat
 *   goes every `heartbeat_seconds` from then on.
 * - Closes follow the contract's client rule (`WS_CLOSE_CODES`): 4001/4002 refresh the token and
 *   reconnect at once, 4003 signs out, 1001 reconnects at once (once), 4008 waits out the
 *   `retry_after_seconds` its error frame gave (60 s when none), and any other close backs off with
 *   full jitter (1 s doubling to 30 s; reset once a socket has stayed open 60 s).
 * - A token about to expire is renewed and the socket reopened before the server closes it.
 * - Leaving the foreground closes it (`pause`, pushes cover the background); `resume` reopens it.
 *   Offline holds every attempt until the network is back.
 * - After any gap, `resync` is emitted once the socket is open again: the screens refetch, so
 *   missed events cost nothing (every event has a REST read, ADR-0019).
 * - `send` resolves with the reply frame that echoes its id, or rejects (an error frame, 10 s with
 *   no answer, or no open socket). It never queues: the outbox is the app's only offline queue.
 *   A send left with no answer for 10 s means the socket is dead: it is reopened (P-1165). Events
 *   the server never answers (typing) go by `notify`, which waits for nothing.
 * - Liveness (P-1165, TRX-939): each heartbeat carries an id. A server that answers heartbeats
 *   (P-1170) echoes it; once one answer has come on a socket, a heartbeat with no answer within
 *   `HEARTBEAT_ACK_TIMEOUT_MS` means the socket is dead and it is reopened. Against a server that
 *   never answers, the timeout is never armed.
 * - A network change is always checked: going offline drops the socket (it waits for the network),
 *   and a new connection (Wi-Fi to cellular, say) reopens an open or opening socket at once, since
 *   the old one may be dead without a close.
 * - A frame that does not parse is dropped and reported with its type at most, never its contents.
 */

export type SocketState =
  'idle' | 'connecting' | 'authenticating' | 'open' | 'backoff' | 'paused' | 'signed_out';

/** The part of a WebSocket the client uses (React Native's own `WebSocket`). */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
}

type Timer = ReturnType<typeof setTimeout>;

export interface SocketPorts {
  url: string;
  connect: (url: string) => SocketLike;
  accessToken: () => string | null;
  /** Epoch ms when the access token stops working; null when unknown. */
  accessTokenExpiresAt: () => number | null;
  /** The next access token, or null when the session has ended. */
  refresh: () => Promise<string | null>;
  signOut: () => void;
  online: () => boolean;
  now: () => number;
  setTimeout: (run: () => void, ms: number) => Timer;
  clearTimeout: (timer: Timer | undefined) => void;
  random: () => number;
  report: (error: Error) => void;
  onState?: (state: SocketState) => void;
}

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 30_000;
/** A socket open this long resets the backoff. */
export const BACKOFF_RESET_MS = 60_000;
/** A 4008 close with no `retry_after_seconds` waits this long. */
export const RATE_LIMITED_WAIT_MS = 60_000;
export const SEND_TIMEOUT_MS = 10_000;
/** Once a socket has answered one heartbeat, a heartbeat with no answer this long means it is dead. */
export const HEARTBEAT_ACK_TIMEOUT_MS = 10_000;
/** As the API client (`REFRESH_AHEAD_MS`): a token this close to its end is renewed first. */
export const RENEW_AHEAD_MS = 30_000;

/** Full jitter: a random wait up to the doubled base, capped. */
export const backoffMs = (attempt: number, random: () => number) =>
  Math.floor(random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt));

export class SocketSendError extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`socket send refused: ${code}`);
    this.name = 'SocketSendError';
  }
}

export interface SocketClient {
  readonly bus: EventBus;
  state(): SocketState;
  /** Opens the socket (signed in, app in front). */
  start(): void;
  /** App left the foreground: closes it, no reconnect. */
  pause(): void;
  /** App came back: reopens it, then `resync`. */
  resume(): void;
  /** Signed out: closes it and forgets everything. */
  stop(): void;
  /**
   * The network changed. Offline drops the socket; back online retries at once; `switched` (a new
   * connection, online before and after) reopens an open or opening socket.
   */
  networkChanged(online: boolean, switched?: boolean): void;
  /** An event the server answers (an echoed frame or an error); 10 s of silence means a dead socket. */
  send(type: string, data?: unknown): Promise<ServerFrame>;
  /**
   * An event the server never answers (typing, P-1165): sent with no id and not waited on. False
   * when there is no open socket; nothing is queued.
   */
  notify(type: string, data?: unknown): boolean;
}

/** `https://api…/` to `wss://api…/v1/ws`. */
export const socketUrl = (apiUrl: string, path: string) =>
  `${apiUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}${path}`;

export const createSocketClient = (ports: SocketPorts): SocketClient => {
  const bus = createEventBus();
  let state: SocketState = 'idle';
  let socket: SocketLike | null = null;
  let attempt = 0;
  let goingAwayUsed = false;
  let retryAfterMs: number | null = null;
  /** A socket was open before and has been lost since: the next `ready` emits `resync`. */
  let gap = false;
  let seq = 0;
  let retry: Timer | undefined;
  let heartbeat: Timer | undefined;
  let stable: Timer | undefined;
  let renew: Timer | undefined;
  let ackWait: Timer | undefined;
  /** This socket has answered a heartbeat, so a missing answer means it is dead (P-1170). */
  let acks = false;
  /** The id of the heartbeat waiting for its answer. */
  let beatId: string | null = null;
  const pending = new Map<
    string,
    { resolve: (frame: ServerFrame) => void; reject: (error: Error) => void; timer: Timer }
  >();

  /** Paused or signed out (read afresh: it can change while a refresh is awaited). */
  const halted = () => state === 'paused' || state === 'signed_out';
  const set = (next: SocketState) => {
    state = next;
    ports.onState?.(next);
  };
  const clearTimers = () => {
    ports.clearTimeout(retry);
    ports.clearTimeout(heartbeat);
    ports.clearTimeout(stable);
    ports.clearTimeout(renew);
    ports.clearTimeout(ackWait);
    retry = heartbeat = stable = renew = ackWait = undefined;
    acks = false;
    beatId = null;
  };
  const failPending = (code: string) => {
    for (const [id, entry] of pending) {
      ports.clearTimeout(entry.timer);
      entry.reject(new SocketSendError(code));
      pending.delete(id);
    }
  };
  /** Detaches and closes the current socket; its own close event is then ignored. */
  const drop = (code = 1000) => {
    const current = socket;
    socket = null;
    if (!current) return;
    current.onopen = current.onmessage = current.onclose = current.onerror = null;
    try {
      current.close(code);
    } catch {
      // Already closed.
    }
  };
  const lost = () => {
    clearTimers();
    failPending('socket_closed');
    if (state === 'open') bus.emit('disconnected', undefined);
  };

  const scheduleRetry = (ms: number) => {
    set('backoff');
    ports.clearTimeout(retry);
    // Offline, `connect` stops at once and waits for `networkChanged(true)`.
    retry = ports.setTimeout(() => void connect(), ms);
  };
  const backoff = () => {
    const wait = backoffMs(attempt, ports.random);
    attempt += 1;
    scheduleRetry(wait);
  };

  /** The socket stopped answering: reopen it (a gap, so the screens resync). */
  const dead = () => {
    if (state !== 'open') return;
    ports.report(new Error('realtime: the socket stopped answering; reopened'));
    void reopen(false);
  };

  const beat = (seconds: number) => {
    heartbeat = ports.setTimeout(() => {
      seq += 1;
      beatId = `h${seq}`;
      socket?.send(JSON.stringify({ type: PRESENCE_HEARTBEAT, id: beatId }));
      if (acks) {
        ports.clearTimeout(ackWait);
        ackWait = ports.setTimeout(dead, HEARTBEAT_ACK_TIMEOUT_MS);
      }
      beat(seconds);
    }, seconds * 1000);
  };

  const armRenew = () => {
    const expiresAt = ports.accessTokenExpiresAt();
    if (expiresAt === null) return;
    const wait = Math.max(0, expiresAt - RENEW_AHEAD_MS - ports.now());
    renew = ports.setTimeout(() => void reopen(true), wait);
  };

  const onFrame = (raw: unknown) => {
    let parsed: unknown;
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    const frame = ServerFrameSchema.safeParse(parsed);
    if (!frame.success) {
      ports.report(new Error('realtime: a frame that does not parse was dropped'));
      return;
    }
    const { type, id, data } = frame.data;
    if (type === PRESENCE_HEARTBEAT) {
      // A heartbeat's answer (P-1170, `{ type, id, data: {} }`): this socket is alive, and from now on must keep answering.
      if (id !== undefined && id === beatId) {
        acks = true;
        beatId = null;
        ports.clearTimeout(ackWait);
        ackWait = undefined;
      }
      return;
    }
    if (type === WS_READY_FRAME) {
      const ready = ReadyFrameDataSchema.safeParse(data);
      set('open');
      goingAwayUsed = false;
      retryAfterMs = null;
      stable = ports.setTimeout(() => {
        attempt = 0;
      }, BACKOFF_RESET_MS);
      beat(ready.success ? ready.data.heartbeat_seconds : WS_HEARTBEAT_SECONDS);
      armRenew();
      bus.emit('connected', undefined);
      if (gap) {
        gap = false;
        bus.emit('resync', undefined);
      }
      return;
    }
    if (type === WS_ERROR_FRAME) {
      const error = ErrorFrameDataSchema.safeParse(data);
      const code = error.success ? error.data.code : 'internal';
      const after = error.success ? (error.data.retry_after_seconds ?? null) : null;
      if (after !== null) retryAfterMs = after * 1000;
      const waiting = id ? pending.get(id) : undefined;
      if (waiting && id) {
        ports.clearTimeout(waiting.timer);
        pending.delete(id);
        waiting.reject(new SocketSendError(code, after));
      }
      return;
    }
    const waiting = id ? pending.get(id) : undefined;
    if (waiting && id) {
      ports.clearTimeout(waiting.timer);
      pending.delete(id);
      waiting.resolve(frame.data);
    }
    bus.emit(type, data, id);
  };

  const onClose = (code: number) => {
    socket = null;
    lost();
    gap = true;
    if (code === WS_CLOSE_CODES.session_revoked) {
      set('signed_out');
      ports.signOut();
      return;
    }
    if (code === WS_CLOSE_CODES.token_expired || code === WS_CLOSE_CODES.unauthenticated) {
      void reopen(true);
      return;
    }
    if (code === WS_CLOSE_CODES.going_away && !goingAwayUsed) {
      goingAwayUsed = true;
      void connect();
      return;
    }
    if (code === WS_CLOSE_CODES.rate_limited) {
      const wait = Math.max(retryAfterMs ?? RATE_LIMITED_WAIT_MS, backoffMs(attempt, ports.random));
      attempt += 1;
      scheduleRetry(wait);
      return;
    }
    backoff();
  };

  const connect = async (): Promise<void> => {
    if (halted()) return;
    ports.clearTimeout(retry);
    retry = undefined;
    if (!ports.online()) {
      set('backoff');
      return;
    }
    let token = ports.accessToken();
    const expiresAt = ports.accessTokenExpiresAt();
    if (!token || (expiresAt !== null && expiresAt - RENEW_AHEAD_MS <= ports.now())) {
      token = await ports.refresh().catch(() => null);
      if (halted()) return;
      if (!token) {
        // The session client signs out when the session has ended; a failed refresh backs off.
        if (ports.accessToken() === null) {
          set('idle');
          return;
        }
        backoff();
        return;
      }
    }
    set('connecting');
    const next = ports.connect(ports.url);
    socket = next;
    const auth = token;
    next.onopen = () => {
      if (socket !== next) return;
      set('authenticating');
      next.send(JSON.stringify({ type: WS_AUTH_FRAME, data: { token: auth } }));
    };
    next.onmessage = (event) => {
      if (socket === next) onFrame(event.data);
    };
    next.onclose = (event) => {
      if (socket === next) onClose(event.code);
    };
    next.onerror = () => undefined; // A close always follows.
  };

  /** Closes the current socket on purpose and connects again (with a fresh token if asked). */
  const reopen = async (refreshFirst: boolean) => {
    const wasOpen = state === 'open';
    drop();
    lost();
    if (wasOpen) gap = true;
    if (refreshFirst) {
      const token = await ports.refresh().catch(() => null);
      if (halted()) return;
      if (!token) {
        if (ports.accessToken() === null) set('idle');
        else backoff();
        return;
      }
    }
    await connect();
  };

  return {
    bus,
    state: () => state,
    start() {
      if (state === 'signed_out') state = 'idle';
      if (state !== 'idle' && state !== 'backoff') return;
      void connect();
    },
    pause() {
      const wasOpen = state === 'open';
      drop();
      lost();
      if (wasOpen || state !== 'idle') gap = true;
      set('paused');
    },
    resume() {
      if (state !== 'paused') return;
      gap = true;
      set('idle');
      attempt = 0;
      void connect();
    },
    stop() {
      drop();
      lost();
      gap = false;
      attempt = 0;
      set('idle');
    },
    networkChanged(online, switched = false) {
      const live = state === 'open' || state === 'connecting' || state === 'authenticating';
      if (!online) {
        if (!live) return;
        const wasOpen = state === 'open';
        drop();
        lost();
        if (wasOpen) gap = true;
        // `connect` holds while offline; coming back calls this again.
        set('backoff');
        return;
      }
      if (state === 'backoff') {
        attempt = 0;
        void connect();
        return;
      }
      if (switched && live) {
        attempt = 0;
        void reopen(false);
      }
    },
    notify(type, data) {
      const open = socket;
      if (state !== 'open' || !open) return false;
      open.send(JSON.stringify(data === undefined ? { type } : { type, data }));
      return true;
    },
    send(type, data) {
      const open = socket;
      if (state !== 'open' || !open) return Promise.reject(new SocketSendError('socket_closed'));
      seq += 1;
      const id = `c${seq}`;
      return new Promise<ServerFrame>((resolve, reject) => {
        const timer = ports.setTimeout(() => {
          pending.delete(id);
          reject(new SocketSendError('timeout'));
          // No answer in 10 s: the socket is dead unless it has been replaced since.
          if (socket === open) dead();
        }, SEND_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        open.send(JSON.stringify(data === undefined ? { type, id } : { type, id, data }));
      });
    },
  };
};
