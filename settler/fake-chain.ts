// A JSON-RPC server for one fixed pool and one recorded purchase. It decodes the transactions it receives,
// applies the contract's rules and serves the resulting accounts and history.
import { createHash } from 'node:crypto';
import anchor from '@anchor-lang/core';
import { ed25519 } from '@noble/curves/ed25519';
import { Connection, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  ecvrfConfigAddress,
  ecvrfRecordAddress,
  gachaProgram,
  poolAddress,
  requestEcvrfInstructions,
} from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json' with { type: 'json' };
import paymentsIdl from '../client/idl/payments.json' with { type: 'json' };
import { paidConfigAddress, programId as paymentsProgram } from '../client/payments.mjs';
import fixtures from '../tests/fixtures/ecvrf-contract.json' with { type: 'json' };

const { BN, BorshCoder } = anchor;
const purchased = fixtures.find(({ kind }) => kind === 'inventory')!;
const ticket = new PublicKey(purchased.ticket);
const buyer = new PublicKey(purchased.buyer);
const record = ecvrfRecordAddress(ticket);
const accepted = Number(purchased.acceptedSlot);
const deadline = accepted + 96;
const purchaseSignature = bs58.encode(Buffer.alloc(64, 5));
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const sysvars = new PublicKey('Sysvar1111111111111111111111111111111111111');
const slotHashes = 'SysvarS1otHashes111111111111111111111111111';
const coder = new BorshCoder(idl as unknown as anchor.Idl);
const paymentCoder = new BorshCoder(paymentsIdl as unknown as anchor.Idl);
const hex = (value: string) => Array.from(Buffer.from(value, 'hex'));
const tag = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const tags = { settle: tag('settle_ecvrf'), refund: tag('refund_ecvrf'), claim: tag('claim_payment') };
type Purpose = keyof typeof tags;

/** The seed that proved the recorded purchase, from the first RFC 8032 test key. */
export const recordedSeed = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
export const recordedPurchase = {
  ticket: purchased.ticket,
  buyer: purchased.buyer,
  treasury: purchased.proceeds,
  amount: Number(purchased.amount),
  deployment: purchased.deployment,
  publicKey: purchased.publicKey,
  slotHash: purchased.slotHash,
  accepted,
  deadline,
};

type State = { slot: number; state: 'Pending' | 'Won' | 'Refunded'; claimed: boolean; settledAt: number };
type Landed = { slot: number; err: unknown; message: unknown; accounts: string[] };
export type Call = { id: unknown; method: string; params?: unknown[] };

function encodeMessage(transaction: Transaction) {
  const message = transaction.compileMessage();
  return {
    header: message.header,
    accountKeys: message.accountKeys.map(String),
    recentBlockhash: message.recentBlockhash,
    instructions: message.instructions,
  };
}

export async function createFakeChain(genesisHash: string) {
  let origin = Date.now();
  let base = accepted - 20;
  let states: State[] = [];
  const landed = new Map<string, Landed>();
  // The creation of the pool, which shows that the RPC serves history.
  const created = new Transaction({
    feePayer: PublicKey.default,
    blockhash: PublicKey.default.toBase58(),
    lastValidBlockHeight: 1,
  }).add({ programId: gachaProgram, keys: [], data: Buffer.alloc(0) });
  landed.set(bs58.encode(Buffer.alloc(64, 1)), {
    slot: accepted - 1_000,
    err: null,
    message: encodeMessage(created),
    accounts: [poolAddress.toBase58()],
  });
  const sent: { signature: string; purpose: Purpose }[] = [];
  const payments: { recipient: string; amount: number; slot: number }[] = [];
  /** Sends that reach nobody, as if the reply and the transaction were both lost. */
  let dropped = 0;

  // 250 ms per slot, close to Devnet.
  const slot = () => base + Math.floor((Date.now() - origin) / 250);
  const finalized = () => slot() - 2;
  const at = (limit: number) => states.findLast(({ slot }) => slot <= limit) ?? null;
  const moveTo = (next: number) => {
    base = next;
    origin = Date.now();
  };

  const quoteKey = Buffer.alloc(32, 7);
  const quote = Buffer.from(purchased.quote, 'hex');
  const purchase = new Transaction({
    feePayer: buyer,
    blockhash: PublicKey.default.toBase58(),
    lastValidBlockHeight: 1,
  }).add(
    ...(await requestEcvrfInstructions(
      new Connection('http://127.0.0.1:1'),
      poolAddress,
      buyer,
      Buffer.from(purchased.nonce, 'hex'),
      {
        quote,
        signature: ed25519.sign(quote, quoteKey),
        quoteSigner: new PublicKey(ed25519.getPublicKey(quoteKey)),
      },
    )),
  );

  async function encode(address: string, limit: number): Promise<{ data: Buffer; owner: PublicKey } | null> {
    const state = at(limit);
    const own = async (name: string, value: object) => ({
      data: await coder.accounts.encode(name, value),
      owner: gachaProgram,
    });
    if (address === poolAddress.toBase58()) {
      const settled = Number(state?.state === 'Won');
      // A refund removes its ticket from the queue.
      const queue = state && state.state !== 'Refunded' ? [ticket] : [];
      return own('Pool', {
        admin: PublicKey.default,
        seeded: 100,
        settled,
        root: hex(purchased.root),
        available: new BN(purchased.masks[0]),
        queue,
      });
    }
    if (address === ecvrfConfigAddress(poolAddress).toBase58())
      return own('EcvrfConfig', {
        deployment: hex(purchased.deployment),
        public_key: hex(purchased.publicKey),
      });
    if (address === paidConfigAddress.toBase58())
      return {
        data: await paymentCoder.accounts.encode('PaidConfig', {
          admin: buyer,
          quote_signer: buyer,
          treasury: new PublicKey(purchased.proceeds),
        }),
        owner: paymentsProgram,
      };
    if (address === slotHashes) {
      const data = Buffer.alloc(20_488);
      const slots = Array.from({ length: 512 }, (_, i) => limit - 1 - i).filter((n) => n >= 0);
      data.writeBigUInt64LE(BigInt(slots.length));
      slots.forEach((n, row) => {
        data.writeBigUInt64LE(BigInt(n), 8 + row * 40);
        data.write(n === accepted ? purchased.slotHash : 'cc'.repeat(32), 16 + row * 40, 'hex');
      });
      return { data, owner: sysvars };
    }
    for (const program of [gachaProgram, paymentsProgram])
      if (address === PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0].toBase58()) {
        const data = Buffer.alloc(45);
        data.writeUInt32LE(3);
        data.writeBigUInt64LE(9n, 4);
        data[12] = 1;
        buyer.toBuffer().copy(data, 13);
        return { data, owner: loader };
      }
    if (!state) return null;
    const won = state.state === 'Won';
    if (address === purchased.ticket)
      return own('Ticket', {
        pool: poolAddress,
        buyer,
        request_id: hex(purchased.nonce),
        bump: 255,
        odds_version: new BN(0),
        seed: hex(purchased.seed),
        randomness: record,
        deadline_slot: new BN(deadline),
        payment_mint: new PublicKey(purchased.currency),
        amount: new BN(purchased.amount),
        treasury: new PublicKey(purchased.proceeds),
        claimed: state.claimed,
        state: { [state.state]: {} },
        asset: won ? new PublicKey(purchased.asset) : PublicKey.default,
        tier: 0,
        position: won ? purchased.position : 0,
        declared_value: new BN(0),
        buyback_amount: new BN(0),
        buyback_until: new BN(0),
        available_before: purchased.masks.map((mask) => new BN(mask)),
        weights: purchased.weights,
      });
    if (address === record.toBase58())
      return own('EcvrfRecord', {
        receipt: ticket,
        deployment: hex(purchased.deployment),
        public_key: hex(purchased.publicKey),
        root: hex(purchased.root),
        snapshot: hex(purchased.snapshot),
        quote_digest: hex(purchased.quoteDigest),
        accepted_slot: new BN(accepted),
        timeout: new BN(96),
        pool_mint: PublicKey.default,
        pool_price: new BN(0),
        settlement: won
          ? {
              proof: hex(purchased.proof),
              output: hex(purchased.output),
              commitment: hex(purchased.commitment),
              prize: new PublicKey(purchased.prize),
              slot: new BN(state.settledAt),
              slot_hash: hex(purchased.slotHash),
            }
          : null,
      });
    return null;
  }

  async function account(address: string, options: { dataSlice?: { offset: number; length: number } } = {}) {
    const found = await encode(address, finalized());
    if (!found) return null;
    const { offset = 0, length = found.data.length } = options.dataSlice ?? {};
    return {
      data: [found.data.subarray(offset, offset + length).toString('base64'), 'base64'],
      owner: found.owner.toBase58(),
      executable: false,
      lamports: 1,
      rentEpoch: 0,
    };
  }

  /** The contract's rules. A failed instruction changes nothing. */
  function execute(purpose: Purpose, { data, keys }: TransactionInstruction, now: number) {
    const state = at(now);
    const address = (index: number) => keys[index]?.pubkey.toBase58();
    if (!state) return 'AccountNotFound';
    const next = { ...state, slot: now };
    if (purpose === 'settle') {
      if (state.state !== 'Pending' || now >= deadline) return { InstructionError: [0, { Custom: 7017 }] };
      if (data.subarray(8).toString('hex') !== purchased.proof || address(8) !== purchased.asset)
        return { InstructionError: [0, { Custom: 7007 }] };
      states.push({ ...next, state: 'Won', settledAt: now });
    } else if (purpose === 'refund') {
      if (state.state !== 'Pending' || now < deadline) return { InstructionError: [0, { Custom: 7017 }] };
      states.push({ ...next, state: 'Refunded' });
    } else {
      const recipient = state.state === 'Won' ? purchased.proceeds : purchased.buyer;
      if (state.state === 'Pending' || state.claimed || address(3) !== recipient)
        return { InstructionError: [0, { Custom: 7017 }] };
      states.push({ ...next, claimed: true });
      payments.push({ recipient, amount: Number(purchased.amount), slot: now });
    }
    return null;
  }

  function send(encoded: string) {
    const transaction = Transaction.from(Buffer.from(encoded, 'base64'));
    if (!transaction.verifySignatures()) throw new Error('Unsigned transaction');
    const [instruction, ...others] = transaction.instructions;
    if (others.length || !instruction.programId.equals(gachaProgram))
      throw new Error('Unexpected instruction');
    const purpose = (Object.keys(tags) as Purpose[]).find((name) =>
      instruction.data.subarray(0, 8).equals(tags[name]),
    );
    if (!purpose) throw new Error('Unexpected instruction');
    const signature = bs58.encode(transaction.signature!);
    sent.push({ signature, purpose });
    if (dropped > 0) {
      dropped--;
      return null;
    }
    if (landed.has(signature)) return signature;
    const now = slot() + 1;
    const message = encodeMessage(transaction);
    const err = execute(purpose, instruction, now);
    landed.set(signature, { slot: now, err, message, accounts: message.accountKeys });
    return signature;
  }

  /** The JSON-RPC result, or undefined when the request is lost. */
  async function answer({ method, params = [] }: Call): Promise<unknown> {
    const context = { slot: finalized() };
    const options = (params[1] ?? {}) as {
      commitment?: string;
      dataSlice?: { offset: number; length: number };
    };
    const visible = (signature: string) => {
      const found = landed.get(signature);
      return found && found.slot <= finalized() ? found : null;
    };
    switch (method) {
      case 'getGenesisHash':
        return genesisHash;
      case 'getSlot':
      case 'getBlockHeight':
        return (params[0] as typeof options)?.commitment === 'finalized' ? finalized() : slot();
      case 'getBalance':
        return { context, value: 10_000_000 };
      case 'getProgramAccounts':
        return [];
      case 'getBlockTime':
        return 1_790_000_000;
      case 'getSlotLeaders':
        return [purchased.buyer];
      case 'getAccountInfo':
        return { context, value: await account(params[0] as string, options) };
      case 'getMultipleAccounts':
        return {
          context,
          value: await Promise.all((params[0] as string[]).map((address) => account(address, options))),
        };
      case 'getLatestBlockhash':
        return {
          context,
          value: { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: finalized() + 150 },
        };
      case 'getSignatureStatuses':
        return {
          context,
          value: (params[0] as string[]).map((signature) => {
            const found = landed.get(signature);
            if (!found || found.slot > slot()) return null;
            return { slot: found.slot, confirmations: 0, err: found.err, status: { Ok: null } };
          }),
        };
      case 'getSignaturesForAddress':
        return [...landed]
          .filter(([signature, { accounts }]) => visible(signature) && accounts.includes(params[0] as string))
          .toReversed()
          .map(([signature, { slot, err }]) => ({ signature, slot, err, memo: null }));
      case 'getTransaction': {
        const found = visible(params[0] as string);
        if (!found) return null;
        return {
          slot: found.slot,
          transaction: { signatures: [params[0]], message: found.message },
          meta: { err: found.err, fee: 5_000, preBalances: [], postBalances: [], innerInstructions: [] },
        };
      }
      case 'sendTransaction':
        return send(params[0] as string) ?? undefined;
      default:
        throw new Error(`Unexpected ${method}`);
    }
  }

  return {
    answer,
    slot,
    sent,
    payments,
    moveTo,
    drop: (count: number) => void (dropped = count),
    state: () => at(slot()),
    /** Put the recorded purchase into its slot and go on from there. */
    purchase() {
      moveTo(accepted);
      states = [{ slot: accepted, state: 'Pending', claimed: false, settledAt: 0 }];
      const message = encodeMessage(purchase);
      landed.set(purchaseSignature, { slot: accepted, err: null, message, accounts: message.accountKeys });
    },
  };
}
