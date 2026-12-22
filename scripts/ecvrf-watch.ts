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
  intervalMs: number;
  alarm: Alarm;
  store: {
    watchUntil(): Promise<number>;
    /** Keep the later of the stored time and `until`. */
    extendWatch(until: number): Promise<void>;
  };
  settler: { advanceAll(): Promise<unknown>; recover(): Promise<boolean> };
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
  const { clock, intervalMs, alarm, store, settler } = ports;
  let recoverAt: number | null = 0;
  let checking = false;

  async function recover() {
    if (recoverAt === null || clock.now() < recoverAt) return;
    recoverAt = clock.now() + RECOVERY_RETRY_MS;
    if (await settler.recover()) recoverAt = null;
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

  async function setIfNone() {
    if ((await alarm.next()) === null) await alarm.set(clock.now() + intervalMs);
  }

  async function idle() {
    if ((await reserved()) || (await ports.hasWork())) return false;
    return (await ports.queueHead()) === null;
  }

  return {
    /** Call once when the process starts. */
    async start() {
      await setIfNone();
      await recover();
    },

    /** Call before a quote is signed, with the time it expires. */
    async reserve(quoteExpiresAt: number) {
      await store.extendWatch(quoteExpiresAt);
      await setIfNone();
    },

    async wake() {
      await alarm.set(clock.now() + intervalMs);
      check();
      const [settled] = await Promise.allSettled([settler.advanceAll(), recover()]);
      if (settled.status === 'fulfilled' && (await idle().catch(() => false))) {
        await alarm.clear();
        // A reservation can arrive after `idle` read the time and before the alarm was cleared.
        if (await reserved()) await setIfNone();
      }
    },
  };
}
