import { BorshCoder, EventParser, type Idl } from '@anchor-lang/core';
import { gachaProgram } from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json';
import { failureReason, type Clock } from '../scripts/ecvrf-settler';

/** The part of a WebSocket that the feed uses. */
export interface FeedSocket {
  listen(on: { message(data: string): void; close(): void }): void;
  send(message: string): void;
  close(): void;
}

/** What the feed last said, or null while it cannot be relied on. */
export type FeedState = {
  /** Milliseconds. The feed began, or the logs named a purchase, so the pool must be read after this time. */
  since: number;
  /** Until then, the node that answers over HTTP can still be behind this news, or behind the account. */
  until: number;
  /** Whether a purchase waits for its settlement, according to the account. */
  purchase: boolean;
} | null;

export type FeedEvent = { code: 'feed-open' } | { code: 'feed-lost'; reason: string };

export type PoolFeed = {
  /**
   * Keep the feed for five more minutes. Connect, unless it is connected or the last failure is too recent.
   */
  open(): void;
  state(): FeedState;
  /** When a working connection was last lost, in milliseconds, or 0. */
  lostAt(): number;
  /** Drop a connection that contradicts the settling RPC. */
  distrust(): void;
};

/** A slot arrives about every 250 ms. */
export const SILENCE_MS = 5_000;
const RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 10 * 60_000;
/** The feed outlives the last call of `open` by this long. Otherwise short pauses would cost a connection each. */
const KEPT_MS = 5 * 60_000;
/** How long another node can still answer with an older pool. */
export const LAG_MS = 12_000;
/** The same after a purchase. Its deadline is 96 slots after it, so a later read finds it too late. */
export const PURCHASE_LAG_MS = 30_000;
/** QuickNode bills 15 credits for 0.1 MB of messages, and 30 for one request. */
const BYTES_PER_REQUEST = 200_000;
/**
 * Logs worth this many requests in one UTC day, or 20 MB. Anyone can send transactions that name the pool,
 * and each one sends its logs. Without the limit, they could use up the credits.
 */
const LOG_REQUESTS = 100;

/** `Pool.settled` up to the length of `Pool.queue` in the account. */
export const poolSlice = { offset: 8 + 32 + 1, length: 1 + 32 + 16 + 4 };

/** The queue keeps settled tickets and drops refunded ones. A transfer to the account changes neither. */
function hasPurchase(encoded: string) {
  const data = Buffer.from(encoded, 'base64');
  // An RPC that ignores the slice sends the whole account.
  const at = data.length === poolSlice.length ? 0 : poolSlice.offset;
  return data.readUInt32LE(at + poolSlice.length - 4) > data.readUInt8(at);
}

const events = new EventParser(gachaProgram, new BorshCoder(idl as unknown as Idl));

/** Whether the program itself reports a purchase from `pool`. Another program can log the same text. */
export function logsPurchase(pool: string, { err, logs }: { err: unknown; logs: string[] }) {
  if (err !== null) return false;
  try {
    for (const { name, data } of events.parseLogs(logs))
      if (name === 'DrawRequested' && String(data.pool) === pool) return true;
  } catch {
    // The parser refuses logs that do not begin with a program. They must not end the feed.
  }
  return false;
}

/**
 * The account and the logs report every purchase twice, so one lost message delays nothing. Slots show that
 * the node still follows the chain, because a pool without purchases sends nothing.
 */
export function subscriptions(pool: string, withLogs = true) {
  const commitment = 'finalized';
  const all: [method: string, params: unknown[]][] = [
    ['accountSubscribe', [pool, { encoding: 'base64', commitment, dataSlice: poolSlice }]],
    ['slotSubscribe', []],
  ];
  if (withLogs) all.push(['logsSubscribe', [{ mentions: [pool] }, { commitment }]]);
  return all.map(([method, params], i) => ({ jsonrpc: '2.0', id: i + 1, method, params }));
}

type Message = {
  id?: number;
  result?: unknown;
  method?: string;
  params?: { result: { slot?: number; value?: unknown } };
};

type Connection = {
  socket: FeedSocket | null;
  /** IDs of the subscriptions without an answer. */
  waiting: Set<number>;
  slot: number;
  heardAt: number;
  openedAt: number;
  since: number;
  until: number;
  purchase: boolean;
};

/** A subscription to the pool, so that an unused reservation costs few reads. */
export function createPoolFeed(ports: {
  pool: string;
  connect(): Promise<FeedSocket>;
  clock: Clock;
  /** A purchase arrived, or the connection ended. */
  onChange(): void;
  /** Received data that costs as much as one request. */
  onTraffic(): void;
  /** The part of it that came from logs, counted for the UTC day. */
  logTraffic: { count(): void; today(): number };
  /** Run something later, also when no message arrives. */
  later(run: () => void, ms: number): void;
  report(event: FeedEvent): void;
}): PoolFeed {
  const { pool, connect, clock, onChange, onTraffic, logTraffic, later, report } = ports;
  let current: Connection | null = null;
  let failures = 0;
  let retryAt = 0;
  let lostAt = 0;
  let wantedAt = 0;
  let bytes = 0;
  let logBytes = 0;
  const logsFit = () => logTraffic.today() < LOG_REQUESTS;

  function end(socket?: FeedSocket | null) {
    try {
      socket?.close();
    } catch {
      // It never began, or it has already ended.
    }
  }

  function drop() {
    const socket = current?.socket;
    current = null;
    end(socket);
  }

  function lose(reason: string) {
    const now = clock.now();
    if (current?.openedAt) {
      lostAt = now;
      if (now - current.openedAt >= LONGEST_RETRY_MS) failures = 0;
    }
    retryAt = now + Math.min(RETRY_MS * 2 ** failures, LONGEST_RETRY_MS);
    failures++;
    drop();
    report({ code: 'feed-lost', reason });
  }

  /** A connection can end without a word, and the next pass may be seconds away, or minutes when it is unused. */
  function listenFor(connection: Connection) {
    later(
      () => {
        if (current !== connection) return;
        if (clock.now() - wantedAt > KEPT_MS) return drop();
        if (clock.now() - connection.heardAt <= SILENCE_MS) return listenFor(connection);
        lose('silent');
        onChange();
      },
      connection.heardAt + SILENCE_MS + 1 - clock.now(),
    );
  }

  function announce(connection: Connection) {
    connection.until = clock.now() + PURCHASE_LAG_MS;
    onChange();
  }

  function receive(connection: Connection, data: string) {
    bytes += data.length;
    for (; bytes >= BYTES_PER_REQUEST; bytes -= BYTES_PER_REQUEST) onTraffic();
    const { id, result, method, params } = JSON.parse(data) as Message;
    if (id !== undefined) {
      if (typeof result !== 'number') throw new Error('The subscription was refused');
      connection.waiting.delete(id);
      if (connection.waiting.size || connection.openedAt) return;
      connection.openedAt = connection.since = clock.now();
      connection.until = connection.since + LAG_MS;
      report({ code: 'feed-open' });
    } else if (method === 'slotNotification') {
      const slot = params!.result.slot!;
      if (slot <= connection.slot) return;
      connection.slot = slot;
      connection.heardAt = clock.now();
    } else if (method === 'accountNotification') {
      const before = connection.purchase;
      connection.purchase = hasPurchase((params!.result.value as { data: [string, string] }).data[0]);
      // `purchase` alone keeps the reads going, so a purchase that the logs have named stays the same news.
      if (connection.purchase && !before) announce(connection);
    } else if (method === 'logsNotification') {
      logBytes += data.length;
      for (; logBytes >= BYTES_PER_REQUEST; logBytes -= BYTES_PER_REQUEST) logTraffic.count();
      const value = params!.result.value as Parameters<typeof logsPurchase>[1];
      // The account may have named this purchase already.
      if (!connection.purchase && logsPurchase(pool, value)) {
        connection.since = clock.now();
        announce(connection);
      }
      // The next connection leaves the logs out.
      if (logsFit()) return;
      lose('logs');
      onChange();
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
    if (current !== connection) return end(socket);
    connection.socket = socket;
    connection.heardAt = clock.now();
    guarded('closed', () => {
      socket.listen({
        message: (data) => guarded('format', () => receive(connection, data)),
        close: () =>
          guarded('closed', () => {
            throw new Error('Closed');
          }),
      });
      const requests = subscriptions(pool, logsFit());
      connection.waiting = new Set(requests.map(({ id }) => id));
      for (const request of requests) socket.send(JSON.stringify(request));
    });
  }

  return {
    open() {
      const now = clock.now();
      wantedAt = now;
      if (current || now < retryAt) return;
      current = {
        socket: null,
        waiting: new Set(),
        slot: 0,
        heardAt: now,
        openedAt: 0,
        since: 0,
        until: 0,
        purchase: false,
      };
      listenFor(current);
      void start(current);
    },
    state() {
      if (current && clock.now() - current.heardAt > SILENCE_MS) lose('silent');
      if (!current?.openedAt) return null;
      const { since, until, purchase } = current;
      return { since, until, purchase };
    },
    lostAt: () => lostAt,
    distrust() {
      if (current) lose('contradicted');
    },
  };
}
