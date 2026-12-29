import postgres from 'postgres';

/**
 * P-1248 (TRX-1022; migration 0347): the database channel on which every new review case, and
 * every prompt answer entering review, is announced as `{"kind", "country", "n"}`.
 */
export const ADMIN_QUEUE_CHANNEL = 'admin_queue_changed';

export interface QueueChangeListener {
  close(): Promise<void>;
}

export interface QueueChangeListenerOptions {
  /**
   * A direct (non-pooled) connection: LISTEN lives on one session, which a transaction-mode
   * pooler does not keep. The worker passes its queue connection's URL.
   */
  url: string;
  /** Each notification's payload, as sent. */
  onPayload: (payload: string) => void;
  /** Called each time the session listens: once at start, and again after every reconnect. */
  onListen: () => void;
}

/**
 * Listens on `admin_queue_changed` on a connection of its own. The driver reconnects with backoff
 * when the connection drops and listens again; notifications sent while it was down are lost,
 * which the console's slow poll covers.
 */
export const listenForQueueChanges = async ({
  url,
  onPayload,
  onListen,
}: QueueChangeListenerOptions): Promise<QueueChangeListener> => {
  const sql = postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { application_name: 'worker-queue-listen' },
  });
  await sql.listen(ADMIN_QUEUE_CHANNEL, onPayload, onListen);
  return { close: () => sql.end({ timeout: 5 }) };
};
