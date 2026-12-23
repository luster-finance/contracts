import { failureReason, type Clock } from '../scripts/ecvrf-settler';

/** The part of a WebSocket that the feed uses. */
export interface FeedSocket {
  listen(on: { message(data: string): void; close(): void }): void;
  send(message: string): void;
  close(): void;
}

/** What the feed last said, or null while it cannot be relied on. */
export type FeedState = {
  /** Milliseconds. A purchase from before this time is not announced. */
  since: number;
  /** Whether a purchase waits for its settlement. */
  purchase: boolean;
} | null;

export type FeedEvent = { code: 'feed-open' } | { code: 'feed-lost'; reason: string };

export type PoolFeed = {
  /** Connect, unless it is connected or the last failure is too recent. */
  open(): void;
  close(): void;
  state(): FeedState;
  /** Drop a connection that contradicts the settling RPC. */
  distrust(): void;
};

/** A slot arrives about every 250 ms. */
const SILENCE_MS = 5_000;
const RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 10 * 60_000;
/** QuickNode bills 15 credits for 0.1 MB of messages, and 30 for one request. */
const BYTES_PER_REQUEST = 200_000;

/** `Pool.settled` up to the length of `Pool.queue` in the account. */
export const poolSlice = { offset: 8 + 32 + 1, length: 1 + 32 + 16 + 4 };

/** The queue keeps settled tickets and drops refunded ones. A transfer to the account changes neither. */
function hasPurchase(encoded: string) {
  const data = Buffer.from(encoded, 'base64');
  // An RPC that ignores the slice sends the whole account.
  const at = data.length === poolSlice.length ? 0 : poolSlice.offset;
  return data.readUInt32LE(at + poolSlice.length - 4) > data.readUInt8(at);
}

type Message = {
  id?: number;
  result?: unknown;
  method?: string;
  params?: { result: { slot?: number; value?: { data: [string, string] } } };
};

type Connection = {
  socket: FeedSocket | null;
  /** IDs of the subscriptions without an answer. */
  waiting: Set<number>;
  slot: number;
  heardAt: number;
  since: number;
  purchase: boolean;
};

/**
 * A subscription to the pool, so that an unused reservation costs few reads. It also subscribes to slots.
 * They show that the node still follows the chain, because a pool without purchases sends nothing.
 */
export function createPoolFeed(ports: {
  pool: string;
  connect(): Promise<FeedSocket>;
  clock: Clock;
  /** A purchase arrived, or the connection ended. */
  onChange(): void;
  /** Received data that costs as much as one request. */
  onTraffic(): void;
  report(event: FeedEvent): void;
}): PoolFeed {
  const { pool, connect, clock, onChange, onTraffic, report } = ports;
  let current: Connection | null = null;
  let failures = 0;
  let retryAt = 0;
  let bytes = 0;

  function drop() {
    const socket = current?.socket;
    current = null;
    socket?.close();
  }

  function lose(reason: string) {
    if (current?.since && clock.now() - current.since >= LONGEST_RETRY_MS) failures = 0;
    retryAt = clock.now() + Math.min(RETRY_MS * 2 ** failures, LONGEST_RETRY_MS);
    failures++;
    drop();
    report({ code: 'feed-lost', reason });
  }

  function receive(connection: Connection, data: string) {
    bytes += data.length;
    for (; bytes >= BYTES_PER_REQUEST; bytes -= BYTES_PER_REQUEST) onTraffic();
    const { id, result, method, params } = JSON.parse(data) as Message;
    if (id !== undefined) {
      if (typeof result !== 'number') throw new Error('The subscription was refused');
      connection.waiting.delete(id);
      if (connection.waiting.size || connection.since) return;
      connection.since = clock.now();
      report({ code: 'feed-open' });
    } else if (method === 'slotNotification') {
      const slot = params!.result.slot!;
      if (slot <= connection.slot) return;
      connection.slot = slot;
      connection.heardAt = clock.now();
    } else if (method === 'accountNotification') {
      const before = connection.purchase;
      connection.purchase = hasPurchase(params!.result.value!.data[0]);
      if (connection.purchase && !before) onChange();
    }
  }

  async function start(connection: Connection) {
    /** Run only for the present connection, and end it when `run` fails. */
    const guarded = (reason: string, run: () => void) => {
      if (current !== connection) return;
      try {
        run();
      } catch {
        lose(reason);
        onChange();
      }
    };
    let socket: FeedSocket;
    try {
      socket = await connect();
    } catch (error) {
      if (current === connection) lose(failureReason(error));
      return;
    }
    if (current !== connection) return socket.close();
    connection.socket = socket;
    guarded('closed', () => {
      socket.listen({
        message: (data) => guarded('format', () => receive(connection, data)),
        close: () =>
          guarded('closed', () => {
            throw new Error('Closed');
          }),
      });
      const options = { encoding: 'base64', commitment: 'finalized', dataSlice: poolSlice };
      const subscribe = (id: number, method: string, params: unknown[]) =>
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      subscribe(1, 'accountSubscribe', [pool, options]);
      subscribe(2, 'slotSubscribe', []);
    });
  }

  return {
    open() {
      const now = clock.now();
      if (current || now < retryAt) return;
      current = { socket: null, waiting: new Set([1, 2]), slot: 0, heardAt: now, since: 0, purchase: false };
      void start(current);
    },
    close: drop,
    state() {
      if (current && clock.now() - current.heardAt > SILENCE_MS) lose('silent');
      return current?.since ? { since: current.since, purchase: current.purchase } : null;
    },
    distrust() {
      if (current) lose('contradicted');
    },
  };
}
