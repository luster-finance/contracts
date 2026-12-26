import { findEcvrfSlotHash, gachaProgram, type EcvrfAdmission } from '../client/gacha.mjs';
import { decodeQuote } from '../client/payments.mjs';
import type { Purchase, SettlementJob } from './ecvrf-settlement';
import type { SavedProof } from './ecvrf-proofs';
import { failureReason, RpcFailure, type Clock } from './ecvrf-settler';

/** SlotHashes keeps the accepted slot for at least this many slots. */
const READABLE_SLOTS = 512;
/** Between two reads of a history that the RPC does not have: 1, 8, 64 and 512 minutes, and then a day. */
const HISTORY_WAIT = { first: 60_000, factor: 8, longest: 86_400_000 };

/** What one RPC returned for the accepted slot. `data` is the whole SlotHashes account in base64. */
export type SlotHashReading = {
  source: string;
  status: 'found' | 'missing' | 'expired' | 'unreadable';
  contextSlot: number | null;
  slotHash: string | null;
  data: string | null;
};

export type DrawOutcome =
  | { status: 'settled'; signature: string; slot: number; slotHash: string }
  | { status: 'refunded'; signature: string; slot: number };

/** What the accounts of an open ticket show without its transactions. */
export type OutcomeState = { status: 'settled'; slot: number } | { status: 'refunded' };

type ProgramState = { deployedSlot: number; upgradeAuthority: string | null };
export type ProgramsView = {
  contextSlot: number;
  gacha: ProgramState;
  payments: ProgramState;
  quoteSigner: string;
  treasury: string;
};

export type ProgramChange = {
  program: 'gacha' | 'payments';
  signature: string;
  slot: number;
  kind: 'deploy' | 'upgrade' | 'set-authority' | 'extend' | 'close' | 'other';
};

/** What the checker reads. The first source is the RPC that settlement uses. Reads throw `RpcFailure`. */
export interface CheckChain {
  sources: readonly { name: string; read(): Promise<{ contextSlot: number; data: Uint8Array }> }[];
  finalizedSlot(): Promise<number>;
  /** The proof is null when the draw could be read but its transactions do not prove it yet. */
  readRecord(
    ticket: string,
    /** The saved signature of the purchase, if there is one. The proof must name it. */
    purchase?: string,
  ): Promise<{ outcome: DrawOutcome; admission: EcvrfAdmission; proof: SavedProof | null }>;
  /** Whether both accounts of the ticket are closed. */
  readTicket(purchase: Purchase): Promise<{ state: string }>;
  /** Null fields when the RPC no longer has the block. */
  readAdmissionBlock(slot: number): Promise<{ time: number | null; leader: string | null }>;
  readPrograms(): Promise<ProgramsView>;
  /** Changes of either program after `slot`, or null when the history is incomplete. */
  readProgramHistory(slot: number): Promise<ProgramChange[] | null>;
}

export interface CheckStore {
  /** Tickets with a settlement job and no `markPublished`, except for those that wait at `now`. */
  unpublished(now: number): Promise<string[]>;
  /** How often `awaitHistory` was called for this record. */
  missedHistory(ticket: string): Promise<number>;
  /** Leave this record alone until `at`. */
  awaitHistory(ticket: string, at: number): Promise<void>;
  loadJob(ticket: string): Promise<SettlementJob | null>;
  readings(ticket: string): Promise<SlotHashReading[]>;
  /** Keep the first reading of each source. */
  addReading(ticket: string, reading: SlotHashReading): Promise<void>;
  loadDraft(ticket: string): Promise<string | null>;
  /** Keep the proof of a finished draw until its public file was read back. */
  saveProof(ticket: string, proof: SavedProof): Promise<void>;
  /** Keep the first draft, so a restart publishes the same bytes. */
  saveDraft(ticket: string, body: string): Promise<void>;
  /** Create the public file only if the key is absent, and compare the bodies otherwise. Never overwrite. */
  publish(key: string, body: string): Promise<'stored' | 'same' | 'different'>;
  markPublished(ticket: string): Promise<void>;
}

export type CheckEvent =
  | { code: 'slot-hash-unreadable'; ticket: string; source: string; reason: string }
  | { code: 'slot-hash-mismatch' | 'program-changed' | 'record-conflict'; ticket: string }
  /** The ticket is closed and the RPC does not have its transactions. Reported once, and read again later. */
  | { code: 'history-unavailable'; ticket: string }
  | { code: 'check-unavailable'; ticket: string; reason: string };

type CheckInput = {
  genesisHash: string;
  admission: EcvrfAdmission;
  block: { time: number | null; leader: string | null };
  readings: SlotHashReading[];
  outcome: DrawOutcome;
  programs: ProgramsView;
  programHistory: ProgramChange[] | null;
  drill: number | null;
  writtenAt: number;
};

function compareSlotHash(readings: SlotHashReading[], recorded: string) {
  if (readings.some(({ status, slotHash }) => status === 'missing' || (slotHash && slotHash !== recorded)))
    return 'mismatch';
  // One RPC cannot vouch for its own answer.
  if (readings.length < 2) return 'single-source';
  return readings.filter(({ status }) => status === 'found').length > 1 ? 'match' : 'unconfirmed';
}

/** The `EcvrfBound` event of the admission. A refund leaves no proof, and its record account can close. */
function boundFields(admission: EcvrfAdmission) {
  const { ticket: receipt, masks: available } = admission;
  const { deployment, publicKey, root, snapshot, weights, quoteBinding, quoteDigest } = admission;
  const { acceptedSlot, timeout, proceeds, poolMint, poolPrice, quoteSigner } = admission;
  return {
    receipt,
    deployment,
    publicKey,
    root,
    snapshot,
    available,
    weights,
    quoteBinding,
    quoteDigest,
    acceptedSlot,
    timeout,
    proceeds,
    poolMint,
    poolPrice,
    quoteSigner,
  };
}

/** Build the public record of one draw. It names every field, so nothing else of the worker can enter it. */
export function ecvrfCheckRecord(input: CheckInput) {
  const { genesisHash, admission, block, readings, outcome, programs, programHistory, drill, writtenAt } =
    input;
  const program = gachaProgram.toBase58();
  const acceptedSlot = Number(admission.acceptedSlot);
  const { signature, slot } = outcome;
  // An instruction in the slot of an upgrade still runs the previous version.
  const deployedAfterAdmission = [programs.gacha, programs.payments].some(
    ({ deployedSlot }) => deployedSlot >= acceptedSlot,
  );
  return {
    key: `ecvrf-checks/${genesisHash}/${program}/${admission.ticket}.json`,
    record: {
      format: 'ecvrf-check-1',
      genesisHash,
      program,
      pool: admission.pool,
      ticket: admission.ticket,
      admission: {
        signature: admission.signature,
        acceptedSlot,
        blockTime: block.time,
        leader: block.leader,
        quoteExpiresAt: Number(decodeQuote(Buffer.from(admission.quote, 'hex')).expiresAt),
      },
      slotHashes: readings,
      outcome:
        outcome.status === 'settled'
          ? {
              status: outcome.status,
              signature,
              slot,
              slotHash: outcome.slotHash,
              comparison: compareSlotHash(readings, outcome.slotHash),
            }
          : { status: outcome.status, signature, slot, bound: boundFields(admission) },
      programs,
      deployedAfterAdmission,
      programHistory,
      /** The operator withheld this settlement on purpose, to rehearse a refund. */
      drill,
      writtenAt,
    },
  };
}

type Ports = {
  genesisHash: string;
  store: CheckStore;
  chain: CheckChain;
  clock: Clock;
  report(event: CheckEvent): void;
};

/** Record each draw next to its settlement. It never changes a settlement job or sends a transaction. */
export function createEcvrfChecker({ genesisHash, store, chain, clock, report }: Ports) {
  const names = chain.sources.map(({ name }) => name);
  // Names are published, so a URL must not pass as one.
  if (new Set(names).size !== names.length || !names.every((name) => /^[a-z0-9-]{1,32}$/.test(name)))
    throw new RangeError('Invalid RPC source name');

  async function readSource(ticket: string, acceptedSlot: string, source: CheckChain['sources'][number]) {
    try {
      const { contextSlot, data } = await source.read();
      const found = findEcvrfSlotHash(data, acceptedSlot);
      if (found.status === 'pending') return;
      if (found.status === 'malformed') {
        report({ code: 'slot-hash-unreadable', ticket, source: source.name, reason: 'format' });
        return;
      }
      await store.addReading(ticket, {
        source: source.name,
        status: found.status,
        contextSlot,
        slotHash: found.status === 'found' ? found.slotHash : null,
        data: found.status === 'expired' ? null : Buffer.from(data).toString('base64'),
      });
    } catch (error) {
      report({ code: 'slot-hash-unreadable', ticket, source: source.name, reason: failureReason(error) });
    }
  }

  async function draft(
    ticket: string,
    { purchase, drill, admission: saved }: SettlementJob,
    readings: SlotHashReading[],
  ) {
    const { acceptedSlot } = purchase;
    const [{ outcome, admission, proof }, programs, block, programHistory] = await Promise.all([
      chain.readRecord(ticket, saved?.signature),
      chain.readPrograms(),
      chain.readAdmissionBlock(acceptedSlot),
      chain.readProgramHistory(acceptedSlot).catch(() => null),
    ]);
    // The record is published after its draft, and nothing is closed before both.
    if (proof) await store.saveProof(ticket, proof);
    const built = ecvrfCheckRecord({
      genesisHash,
      admission,
      block,
      readings,
      outcome,
      programs,
      programHistory,
      drill,
      writtenAt: clock.now(),
    });
    await store.saveDraft(ticket, JSON.stringify(built));
    const { record } = built;
    if (record.outcome.status === 'settled' && record.outcome.comparison === 'mismatch')
      report({ code: 'slot-hash-mismatch', ticket });
    if (record.deployedAfterAdmission || record.programHistory?.length)
      report({ code: 'program-changed', ticket });
  }

  async function run(ticket: string) {
    const job = await store.loadJob(ticket);
    if (!job) return;
    if ((await store.loadDraft(ticket)) === null) {
      const { acceptedSlot } = job.purchase;
      const saved = new Set((await store.readings(ticket)).map(({ source }) => source));
      await Promise.all(
        chain.sources
          .filter(({ name }) => !saved.has(name))
          .map((source) => readSource(ticket, String(acceptedSlot), source)),
      );
      if (!job.outcome) return;
      const readings = new Map((await store.readings(ticket)).map((reading) => [reading.source, reading]));
      // A reading under a former name of an RPC does not replace the one that the record will name.
      const missing = names.some((name) => !readings.has(name));
      if (missing && (await chain.finalizedSlot()) <= acceptedSlot + READABLE_SLOTS) return;
      await draft(
        ticket,
        job,
        names.map(
          (source) =>
            readings.get(source) ?? {
              source,
              status: 'unreadable',
              contextSlot: null,
              slotHash: null,
              data: null,
            },
        ),
      );
    }
    const { key, record } = JSON.parse((await store.loadDraft(ticket))!) as ReturnType<
      typeof ecvrfCheckRecord
    >;
    if ((await store.publish(key, JSON.stringify(record))) === 'different')
      report({ code: 'record-conflict', ticket });
    await store.markPublished(ticket);
  }

  /** Somebody closed the ticket before its record was made, and the RPC does not have its history either. */
  async function lacksHistory(ticket: string, error: unknown) {
    if (!(error instanceof RpcFailure) || error.reason !== 'history') return false;
    const job = await store.loadJob(ticket);
    return !!job && (await chain.readTicket(job.purchase)).state === 'closed';
  }

  async function check(ticket: string) {
    try {
      await run(ticket);
    } catch (error) {
      const newer = error instanceof RpcFailure && error.reason === 'version';
      if (newer || (await lacksHistory(ticket, error).catch(() => false))) {
        // One answer does not show that the history is lost, so the record stays unpublished. A newer version of
        // the SDK can read the rest.
        const missed = await store.missedHistory(ticket);
        const { first, factor, longest } = HISTORY_WAIT;
        await store.awaitHistory(ticket, clock.now() + Math.min(first * factor ** missed, longest));
        if (missed) return;
        if (newer) report({ code: 'check-unavailable', ticket, reason: 'version' });
        else report({ code: 'history-unavailable', ticket });
        return;
      }
      report({ code: 'check-unavailable', ticket, reason: failureReason(error) });
    }
  }

  return {
    check,
    async checkAll() {
      await Promise.all((await store.unpublished(clock.now())).map(check));
    },
  };
}
