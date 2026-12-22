import { ecvrfReplayRule, type EcvrfAdmission } from '../client/gacha.mjs';
import type { Draw, Snapshot } from '../indexer/model';

type RegisteredPool = { pool: string; deployment: string };

export type FinalizedTicket = {
  pool: string;
  buyer: string;
  deadlineSlot: string;
  status: 'pending' | 'settled' | 'refunded' | 'boughtBack';
  asset: string | null;
};

type PreparedSettlement = {
  signature: string;
  lastValidBlockHeight: number;
  send(): Promise<void>;
};

type SettlementIo = {
  readDraw(receipt: string): Promise<Snapshot<Draw> | null>;
  readFinalizedTicket(admission: EcvrfAdmission): Promise<FinalizedTicket>;
  confirmedSlot(): Promise<number>;
  finalizedBlockHeight(): Promise<number>;
  prepare(admission: EcvrfAdmission): Promise<PreparedSettlement | null>;
};

export type SettlementResult =
  | { status: 'submitted' | 'awaiting-finality'; signature: string }
  | { status: 'settled'; buyer: string; asset: string }
  | { status: 'refunded' | 'expired' | 'unverified' };

export function createEcvrfSettlement(target: RegisteredPool, io: SettlementIo) {
  const { pool, deployment } = target;
  const running = new Map<string, Promise<SettlementResult>>();
  const outstanding = new Map<string, Omit<PreparedSettlement, 'send'>>();

  async function process(receipt: string): Promise<SettlementResult> {
    const snapshot = await io.readDraw(receipt);
    const draw = snapshot?.data;
    const admission = draw?.ecvrf?.admission;
    if (
      !snapshot?.finalized ||
      !draw ||
      !admission ||
      draw.provider !== 'ecvrf' ||
      draw.replayRule !== ecvrfReplayRule ||
      draw.id !== receipt ||
      admission.ticket !== receipt ||
      draw.pool !== pool ||
      admission.pool !== pool ||
      admission.deployment !== deployment ||
      draw.buyer !== admission.buyer ||
      draw.requestId !== admission.nonce ||
      draw.deadlineSlot !== admission.deadlineSlot ||
      draw.payment.mint !== admission.currency ||
      draw.payment.amount !== admission.amount ||
      !Number.isSafeInteger(draw.requestSlot) ||
      !Number.isSafeInteger(snapshot.finalized.slot) ||
      snapshot.finalized.slot < draw.requestSlot ||
      admission.acceptedSlot !== String(draw.requestSlot)
    )
      return { status: 'unverified' };

    const previous = outstanding.get(receipt);
    // Read the finalized height before reading the ticket when reconciling a prior attempt.
    const finalizedHeight = previous ? await io.finalizedBlockHeight() : null;
    const ticket = await io.readFinalizedTicket(admission).catch(() => null);
    if (
      !ticket ||
      ticket.pool !== pool ||
      ticket.buyer !== admission.buyer ||
      ticket.deadlineSlot !== admission.deadlineSlot
    )
      return { status: 'unverified' };

    if (ticket.status === 'settled' || ticket.status === 'boughtBack') {
      if (!ticket.asset) return { status: 'unverified' };
      outstanding.delete(receipt);
      return { status: 'settled', buyer: ticket.buyer, asset: ticket.asset };
    }
    if (ticket.asset !== null) return { status: 'unverified' };
    if (ticket.status === 'refunded') {
      outstanding.delete(receipt);
      return { status: 'refunded' };
    }
    if (
      previous &&
      (finalizedHeight === null ||
        !Number.isSafeInteger(finalizedHeight) ||
        finalizedHeight <= previous.lastValidBlockHeight)
    )
      return { status: 'awaiting-finality', signature: previous.signature };

    outstanding.delete(receipt);
    if (draw.status !== 'pending' || draw.ecvrf?.settlement !== null) return { status: 'unverified' };
    const deadline = BigInt(ticket.deadlineSlot);
    if (BigInt(await io.confirmedSlot()) >= deadline) return { status: 'expired' };
    const prepared = await io.prepare(admission);
    if (!prepared) return { status: 'unverified' };
    if (BigInt(await io.confirmedSlot()) >= deadline) return { status: 'expired' };

    const { signature, lastValidBlockHeight } = prepared;
    outstanding.set(receipt, { signature, lastValidBlockHeight });
    try {
      await prepared.send();
      return { status: 'submitted', signature };
    } catch {
      return { status: 'awaiting-finality', signature };
    }
  }

  return (receipt: string): Promise<SettlementResult> => {
    const existing = running.get(receipt);
    if (existing) return existing;
    const result = process(receipt).finally(() => running.delete(receipt));
    running.set(receipt, result);
    return result;
  };
}
