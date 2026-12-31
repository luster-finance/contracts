// A JSON-RPC server for one fixed pool and one recorded purchase. It decodes the transactions it receives,
// applies the contract's rules and serves the resulting accounts and history.
import { createHash } from 'node:crypto';
import anchor from '@anchor-lang/core';
import { ed25519 } from '@noble/curves/ed25519';
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  closeEcvrfTicketInstruction,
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
const closeNotReady = idl.errors.find(({ name }) => name === 'CloseNotReady')!.code;
const purchaseSignature = bs58.encode(Buffer.alloc(64, 5));
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const sysvars = new PublicKey('Sysvar1111111111111111111111111111111111111');
const slotHashes = 'SysvarS1otHashes111111111111111111111111111';
const clockAddress = 'SysvarC1ock11111111111111111111111111111111';
/** Any program that calls Gacha for somebody. */
const wrapper = new PublicKey('Wrapper111111111111111111111111111111111111');
const stranger = Keypair.fromSeed(Buffer.alloc(32, 11));
export const strangerAddress = stranger.publicKey.toBase58();
const offline = new Connection('http://127.0.0.1:1');
const coder = new BorshCoder(idl as unknown as anchor.Idl);
const paymentCoder = new BorshCoder(paymentsIdl as unknown as anchor.Idl);
const hex = (value: string) => Array.from(Buffer.from(value, 'hex'));
const tag = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const tags = {
  settle: tag('settle_ecvrf'),
  refund: tag('refund_ecvrf'),
  claim: tag('claim_payment'),
  close: tag('close_ecvrf_ticket'),
};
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

type State = {
  slot: number;
  state: 'Pending' | 'Won' | 'Refunded';
  claimed: boolean;
  settledAt: number;
  closed: boolean;
};
type Inner = { index: number; instructions: object[] };
type Version = 'legacy' | 0 | 1 | 2;
type Landed = {
  slot: number;
  /** 'legacy' if it is missing, as in the recorded transactions. */
  version?: Version;
  err: unknown;
  message: unknown;
  accounts: string[];
  inner?: Inner[];
  logs?: string[];
};
/** What one instruction did: its events for the log, or the event that a close reports through a CPI. */
type Effect = { state: State; payment?: { recipient: string }; events: Buffer[]; closeEvent?: Buffer };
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

/** An answer of the RPC with an error code. */
export class RpcRefusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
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
  /** `purpose` joins the instructions of one transaction, for example `claim+close`. */
  const sent: { signature: string; purpose: string }[] = [];
  const payments: { recipient: string; amount: number; slot: number }[] = [];
  /** Sends that reach nobody, as if the reply and the transaction were both lost. */
  let dropped = 0;
  let balance = 10_000_000;
  /** Whether the program's accounts can be searched. */
  let indexed = false;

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
    ...(await requestEcvrfInstructions(offline, poolAddress, buyer, Buffer.from(purchased.nonce, 'hex'), {
      quote,
      signature: ed25519.sign(quote, quoteKey),
      quoteSigner: new PublicKey(ed25519.getPublicKey(quoteKey)),
    })),
  );

  /** The program allocates the whole size, also while an optional field is empty. */
  async function sized(name: 'Ticket' | 'EcvrfRecord', value: object) {
    const data = Buffer.alloc(name === 'Ticket' ? 381 : 505);
    (await coder.accounts.encode(name, value)).copy(data);
    return data;
  }

  function encodeTicket({ state, claimed }: State): Promise<Buffer> {
    const won = state === 'Won';
    return sized('Ticket', {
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
      claimed,
      state: { [state]: {} },
      asset: won ? new PublicKey(purchased.asset) : PublicKey.default,
      tier: 0,
      position: won ? purchased.position : 0,
      declared_value: new BN(0),
      buyback_amount: new BN(0),
      buyback_until: new BN(0),
      available_before: purchased.masks.map((mask) => new BN(mask)),
      weights: purchased.weights,
    });
  }

  function encodeRecord({ state, settledAt }: State): Promise<Buffer> {
    return sized('EcvrfRecord', {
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
      settlement:
        state === 'Won'
          ? {
              proof: hex(purchased.proof),
              output: hex(purchased.output),
              commitment: hex(purchased.commitment),
              prize: new PublicKey(purchased.prize),
              slot: new BN(settledAt),
              slot_hash: hex(purchased.slotHash),
            }
          : null,
    });
  }

  const event = (name: string, fields: object) =>
    Buffer.concat([
      createHash('sha256').update(`event:${name}`).digest().subarray(0, 8),
      coder.types.encode(name, fields),
    ]);

  const purchaseEvents = [
    event('DrawRequested', {
      receipt: ticket,
      pool: poolAddress,
      buyer,
      request_id: hex(purchased.nonce),
      seed: hex(purchased.seed),
      randomness: record,
      version: new BN(purchased.oddsVersion),
      payment_mint: new PublicKey(purchased.currency),
      amount: new BN(purchased.amount),
      ticket_price: new BN(purchased.poolPrice),
      deadline_slot: new BN(deadline),
    }),
    event('EcvrfBound', {
      receipt: ticket,
      deployment: hex(purchased.deployment),
      public_key: hex(purchased.publicKey),
      root: hex(purchased.root),
      snapshot: hex(purchased.snapshot),
      available: purchased.masks.map((mask) => new BN(mask)),
      weights: purchased.weights,
      quote_binding: hex(purchased.quoteBinding),
      quote_digest: hex(purchased.quoteDigest),
      accepted_slot: new BN(accepted),
      timeout: new BN(96),
      proceeds: new PublicKey(purchased.proceeds),
      pool_mint: new PublicKey(purchased.poolMint),
      pool_price: new BN(purchased.poolPrice),
      quote_signer: new PublicKey(ed25519.getPublicKey(quoteKey)),
    }),
  ];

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
    if (address === clockAddress) {
      const data = Buffer.alloc(40);
      data.writeBigUInt64LE(BigInt(limit), 0);
      data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1_000)), 32);
      return { data, owner: sysvars };
    }
    if (!state || state.closed) return null;
    if (address === purchased.ticket) return { data: await encodeTicket(state), owner: gachaProgram };
    if (address === record.toBase58()) return { data: await encodeRecord(state), owner: gachaProgram };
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

  /** The contract's rules. Every instruction of one transaction sees the state that the one before left. */
  async function execute(
    purpose: Purpose,
    { data, keys }: TransactionInstruction,
    state: State,
    now: number,
  ): Promise<Effect | { error: unknown }> {
    const fail = (code: number) => ({ error: { Custom: code } });
    const address = (index: number) => keys[index]?.pubkey.toBase58();
    if (state.closed) return fail(3012);
    const next = { ...state, slot: now };
    if (purpose === 'settle') {
      if (state.state !== 'Pending' || now >= deadline) return fail(7017);
      if (data.toString('hex', 8, 88) !== purchased.proof || address(8) !== purchased.asset)
        return fail(7007);
      const delivered = event('EcvrfDelivered', {
        receipt: ticket,
        asset: new PublicKey(purchased.asset),
        prize: new PublicKey(purchased.prize),
        tier: 0,
        position: purchased.position,
        proof: hex(purchased.proof),
        output: hex(purchased.output),
        commitment: hex(purchased.commitment),
        slot_hash: hex(purchased.slotHash),
      });
      return { state: { ...next, state: 'Won', settledAt: now }, events: [delivered] };
    }
    if (purpose === 'refund') {
      if (state.state !== 'Pending' || now < deadline) return fail(7017);
      return { state: { ...next, state: 'Refunded' }, events: [] };
    }
    if (purpose === 'claim') {
      const recipient = state.state === 'Won' ? purchased.proceeds : purchased.buyer;
      if (state.state === 'Pending' || state.claimed || address(3) !== recipient) return fail(7017);
      return { state: { ...next, claimed: true }, payment: { recipient }, events: [] };
    }
    if (state.state === 'Pending' || !state.claimed || address(2) !== purchased.buyer) return fail(7017);
    if (now <= deadline + 256) return fail(closeNotReady);
    const returned = Buffer.alloc(8);
    returned.writeBigUInt64LE(2_940_650n);
    const prefixed = (account: Buffer) => {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(account.length);
      return [size, account];
    };
    const closeEvent = Buffer.concat([
      Buffer.from('e445a52e51cb9a1d', 'hex'),
      createHash('sha256').update('event:EcvrfTicketClosed').digest().subarray(0, 8),
      Buffer.from([1]),
      ...prefixed(await encodeTicket(state)),
      ...prefixed(await encodeRecord(state)),
      returned,
    ]);
    return { state: { ...next, closed: true }, events: [], closeEvent };
  }

  /** Run a transaction in the next slot. It changes everything or nothing. */
  async function land(transaction: Transaction, version?: Version) {
    const signature = bs58.encode(transaction.signature!);
    if (landed.has(signature)) return signature;
    const now = slot() + 1;
    const compiled = transaction.compileMessage();
    const index = (key: PublicKey) => compiled.accountKeys.findIndex((known) => known.equals(key));
    const effects: Effect[] = [];
    const inner: Inner[] = [];
    const logs: string[] = [];
    let state = at(now);
    let err: unknown = state ? null : 'AccountNotFound';
    for (const [i, top] of transaction.instructions.entries()) {
      if (!state || err) break;
      const wrapped = top.programId.equals(wrapper);
      const called = wrapped ? new TransactionInstruction({ ...top, programId: gachaProgram }) : top;
      const effect = await execute(purposeOf(called)!, called, state, now);
      if ('error' in effect) {
        err = { InstructionError: [i, effect.error] };
        break;
      }
      state = effect.state;
      effects.push(effect);
      const height = wrapped ? 2 : 1;
      const instructions = [
        ...(wrapped
          ? [
              {
                programIdIndex: index(gachaProgram),
                accounts: called.keys.map(({ pubkey }) => index(pubkey)),
                data: bs58.encode(called.data),
                stackHeight: 2,
              },
            ]
          : []),
        ...(effect.closeEvent
          ? [
              {
                programIdIndex: index(gachaProgram),
                accounts: [index(called.keys[3].pubkey)],
                data: bs58.encode(effect.closeEvent),
                stackHeight: height + 1,
              },
            ]
          : []),
      ];
      if (instructions.length) inner.push({ index: i, instructions });
      if (wrapped) logs.push(`Program ${wrapper} invoke [1]`);
      logs.push(
        `Program ${gachaProgram} invoke [${height}]`,
        ...effect.events.map((data) => `Program data: ${data.toString('base64')}`),
        `Program ${gachaProgram} success`,
      );
      if (wrapped) logs.push(`Program ${wrapper} success`);
    }
    if (!err) {
      states.push(state!);
      for (const { payment } of effects)
        if (payment) payments.push({ ...payment, amount: Number(purchased.amount), slot: now });
    }
    const message = encodeMessage(transaction);
    landed.set(signature, { slot: now, version, err, message, accounts: message.accountKeys, inner, logs });
    return signature;
  }

  const purposeOf = ({ data }: TransactionInstruction) =>
    (Object.keys(tags) as Purpose[]).find((name) => data.subarray(0, 8).equals(tags[name]));

  async function send(encoded: string) {
    const transaction = Transaction.from(Buffer.from(encoded, 'base64'));
    if (!transaction.verifySignatures()) throw new Error('Unsigned transaction');
    const purposes = transaction.instructions.map((instruction) =>
      instruction.programId.equals(gachaProgram) ? purposeOf(instruction) : undefined,
    );
    if (!purposes.length || purposes.includes(undefined)) throw new Error('Unexpected instruction');
    const signature = bs58.encode(transaction.signature!);
    sent.push({ signature, purpose: purposes.join('+') });
    if (dropped > 0) {
      dropped--;
      return null;
    }
    return land(transaction);
  }

  /** Somebody else sends these instructions, directly or through another program. */
  async function byStranger(
    purposes: Purpose[],
    {
      cpi = false,
      suffix = Buffer.alloc(0),
      version,
    }: { cpi?: boolean; suffix?: Buffer; version?: Version } = {},
  ) {
    const won = at(slot())?.state === 'Won';
    const account = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
    const instruction = (name: Purpose, ...keys: PublicKey[]) =>
      new TransactionInstruction({ programId: gachaProgram, keys: keys.map(account), data: tags[name] });
    const recipient = won ? new PublicKey(purchased.proceeds) : buyer;
    const transaction = new Transaction({
      feePayer: stranger.publicKey,
      blockhash: PublicKey.default.toBase58(),
      lastValidBlockHeight: slot() + 150,
    });
    for (const purpose of purposes) {
      const built = {
        settle: () => {
          const { data, ...rest } = instruction(
            'settle',
            stranger.publicKey,
            ticket,
            record,
            buyer,
            poolAddress,
            gachaProgram,
            gachaProgram,
            gachaProgram,
            new PublicKey(purchased.asset),
          );
          return { ...rest, data: Buffer.concat([data, Buffer.from(purchased.proof, 'hex')]) };
        },
        refund: () => instruction('refund', ticket, record, poolAddress),
        claim: () => instruction('claim', poolAddress, ticket, buyer, recipient, gachaProgram),
        close: () => closeEcvrfTicketInstruction(offline, ticket, buyer),
      }[purpose];
      const { keys, data } = await built();
      transaction.add({
        programId: cpi ? wrapper : gachaProgram,
        keys: cpi ? [...keys, account(gachaProgram)] : keys,
        data: Buffer.concat([data, suffix]),
      });
    }
    transaction.sign(stranger);
    const signature = (await land(transaction, version))!;
    return { signature, err: landed.get(signature)!.err };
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
        return { context, value: balance };
      case 'getProgramAccounts': {
        const found = indexed ? await encode(purchased.ticket, finalized()) : null;
        const { filters = [] } = options as { filters?: { memcmp: { offset: number; bytes: string } }[] };
        const matches = filters.every(({ memcmp: { offset, bytes } }) => {
          const wanted = Buffer.from(bs58.decode(bytes));
          return found?.data.subarray(offset, offset + wanted.length).equals(wanted);
        });
        if (!found || !matches) return [];
        return [{ pubkey: purchased.ticket, account: await account(purchased.ticket, options) }];
      }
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
            const final = found.slot <= finalized();
            return {
              slot: found.slot,
              confirmations: final ? null : 0,
              err: found.err,
              confirmationStatus: final ? 'finalized' : 'processed',
              status: found.err === null ? { Ok: null } : { Err: found.err },
            };
          }),
        };
      case 'getSignaturesForAddress': {
        const { before } = options as { before?: string };
        const entries = [...landed]
          .filter(([signature, { accounts }]) => visible(signature) && accounts.includes(params[0] as string))
          .toReversed()
          .map(([signature, { slot, err }]) => ({ signature, slot, err, memo: null }));
        return entries.slice(entries.findIndex(({ signature }) => signature === before) + 1).slice(0, 1_000);
      }
      case 'getTransaction': {
        const found = visible(params[0] as string);
        if (!found) return null;
        const { version = 'legacy' } = found;
        const { maxSupportedTransactionVersion: max } = options as {
          maxSupportedTransactionVersion?: number;
        };
        if (version !== 'legacy' && !(Number(max) >= version))
          throw new RpcRefusal(
            -32015,
            `Transaction version (${version}) is not supported by the requesting client`,
          );
        const transactionConfig = {
          computeUnitLimit: 1_400_000,
          heapSize: null,
          loadedAccountsDataSizeLimit: null,
          priorityFee: null,
        };
        const versioned = [{ addressTableLookups: [] }, { transactionConfig }, {}];
        const extra = version === 'legacy' ? {} : versioned[version];
        return {
          slot: found.slot,
          version,
          transaction: { signatures: [params[0]], message: { ...(found.message as object), ...extra } },
          meta: {
            err: found.err,
            fee: 5_000,
            preBalances: [],
            postBalances: [],
            innerInstructions: found.inner ?? [],
            logMessages: found.logs ?? null,
          },
        };
      }
      case 'sendTransaction':
        return (await send(params[0] as string)) ?? undefined;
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
    byStranger,
    setBalance: (lamports: number) => void (balance = lamports),
    /** Let `getProgramAccounts` find the ticket. */
    index: () => void (indexed = true),
    /** Transactions of others that name the ticket and `named`, after everything that happened so far. */
    spam(
      count: number,
      {
        named = [],
        err = null,
        version,
      }: { named?: PublicKey[]; err?: object | null; version?: Version } = {},
    ) {
      const keys = [ticket, ...named].map((pubkey) => ({ pubkey, isSigner: false, isWritable: false }));
      // They differ only in the data of their instruction, so one of them is compiled for all.
      const common = encodeMessage(
        new Transaction({
          feePayer: stranger.publicKey,
          blockhash: PublicKey.default.toBase58(),
          lastValidBlockHeight: 1,
        }).add({ programId: wrapper, keys }),
      );
      for (let i = 0; i < count; i++) {
        const instructions = [{ ...common.instructions[0], data: bs58.encode(Buffer.from([i])) }];
        const message = { ...common, instructions };
        const signature = bs58.encode(createHash('sha512').update(`spam ${landed.size}`).digest());
        landed.set(signature, { slot: slot(), version, err, message, accounts: message.accountKeys });
      }
    },
    /** Remove the history since the purchase, as an RPC does after a while. */
    forget() {
      for (const [signature, { slot }] of landed) if (slot >= accepted) landed.delete(signature);
    },
    /** Put the recorded purchase into its slot and go on from there. */
    purchase(version?: Version) {
      moveTo(accepted);
      states = [{ slot: accepted, state: 'Pending', claimed: false, settledAt: 0, closed: false }];
      const message = encodeMessage(purchase);
      landed.set(purchaseSignature, {
        slot: accepted,
        version,
        err: null,
        message,
        accounts: message.accountKeys,
        inner: [],
        logs: [
          `Program ${gachaProgram} invoke [1]`,
          ...purchaseEvents.map((data) => `Program data: ${data.toString('base64')}`),
          `Program ${gachaProgram} success`,
        ],
      });
    },
  };
}
