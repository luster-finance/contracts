import type { Clock } from './ecvrf-settler';

/** Keep watching this long after the last reserved quote expires. */
const GRACE_MS = 30_000;
const RECOVERY_RETRY_MS = 60_000;

/** One wake-up at a time. Setting it replaces the previous one. */
export interface Alarm {
  next(): Promise<number | null>;
  set(at: number): Promise<void>;
  clear(): Promise<void>;
}

type Ports = {
  clock: Clock;
  /** Milliseconds until the next pass. It can change from pass to pass. */
  intervalMs(): number;
  /** Used while no ticket can move without an operator. */
  slowIntervalMs: number;
  alarm: Alarm;
  store: {
    watchUntil(): Promise<number>;
    /** Keep the later of the stored time and `until`. */
    extendWatch(until: number): Promise<void>;
  };
  /**
   * `advanceAll` returns whether another pass can move a ticket. `recover` returns the time of its next scan,
   * true when it needs no other one, or false when it has to be repeated soon.
   */
  settler: { advanceAll(): Promise<boolean>; recover(): Promise<boolean | number> };
  checkAll(): Promise<void>;
  /** Whether any ticket is unfinished or any record unpublished. */
  hasWork(): Promise<boolean>;
  /** The oldest pending ticket of the finalized pool. */
  queueHead(): Promise<string | null>;
  /** Keep the process alive for work that settlement does not wait for. */
  background(work: Promise<void>): void;
};

/** Decide when to run the settler. The host supplies the alarm and calls `wake` when it fires. */
export function createEcvrfWatch(ports: Ports) {
  const { clock, intervalMs, slowIntervalMs, alarm, store, settler } = ports;
  let recoverAt: number | null = 0;
  let checking = false;

  async function recover() {
    if (recoverAt === null || clock.now() < recoverAt) return;
    recoverAt = clock.now() + RECOVERY_RETRY_MS;
    const next = await settler.recover();
    if (next !== false) recoverAt = next === true ? null : next;
  }

  function check() {
    if (checking) return;
    checking = true;
    // A slow second RPC holds up later checks only.
    ports.background(
      ports
        .checkAll()
        .catch(() => {})
        .finally(() => (checking = false)),
    );
  }

  const reserved = async () => clock.now() < (await store.watchUntil()) + GRACE_MS;

  /** Never postpone a pass, because reservations can arrive faster than the interval. */
  async function setWithin() {
    const at = clock.now() + intervalMs();
    const next = await alarm.next();
    if (next === null || next > at) await alarm.set(at);
  }

  async function idle() {
    if ((await reserved()) || (await ports.hasWork())) return false;
    return (await ports.queueHead()) === null;
  }

  return {
    /** Call once when the process starts. */
    async start() {
      await setWithin();
      await recover();
    },

    /** Call before a quote is signed, with the time it expires. */
    async reserve(quoteExpiresAt: number) {
      await store.extendWatch(quoteExpiresAt);
      await setWithin();
    },

    /** Bring the next pass forward to one interval from now. */
    soon: setWithin,

    async wake() {
      await alarm.set(clock.now() + intervalMs());
      check();
      const [settled] = await Promise.allSettled([settler.advanceAll(), recover()]);
      if (settled.status === 'rejected') return;
      const over = await idle().catch(() => false);
      if (over && recoverAt === null) await alarm.clear();
      else if (over) await alarm.set(Math.max(recoverAt!, clock.now() + intervalMs()));
      else if (!settled.value) await alarm.set(clock.now() + slowIntervalMs);
      // The interval can be shorter now than before the pass, which may have found a purchase.
      else await setWithin();
      // A reservation can arrive after `idle` read the time and before the alarm was changed.
      if (await reserved()) await setWithin();
    },
  };
}
