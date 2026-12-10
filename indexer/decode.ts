import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { z } from 'zod';
import gacha from '../client/idl/coin_draw.json';
import inventory from '../client/idl/inventory_draw.json';
import nft from '../client/idl/coin_nft.json';
import { coreProgram, paidInventoryAddress } from '../client/coin-nft.mjs';
import { oraoProgram } from '../client/inventory-draw.mjs';
import { decodeEvent, type MachineEvent } from './events';
import type { Payment } from './model';

import { decodeMarketEvent, expectedMarketEvents, marketProgram, type MarketEvent } from './market-events';

const index = z.number().int().nonnegative();
const ix = z.object({ programIdIndex: index, accounts: z.array(index), data: z.string() });
const keys = z.array(z.string());
const txSchema = z.object({
  transaction: z.object({
    signatures: keys.min(1),
    message: z.object({ accountKeys: keys, instructions: z.array(ix) }),
  }),
  meta: z.object({
    err: z.unknown(),
    innerInstructions: z.array(z.object({ index, instructions: z.array(ix) })).nullable(),
    logMessages: keys.nullable(),
    loadedAddresses: z.object({ writable: keys, readonly: keys }).optional(),
  }),
});
export const oracle = oraoProgram.toBase58();
const core = coreProgram.toBase58();
const legacyInventory = inventory.instructions.filter((i) =>
  ['initialize', 'seed', 'request', 'settle'].includes(i.name),
);
const machineInstructions = new Map(
  Object.entries({
    buyback: 'BuybackExecuted',
    claim_payment: 'PaymentClaimed',
    create_machine: 'PoolCreated',
    fulfill_ticket: 'DrawFulfilled',
    refund_ticket: 'DrawRefunded',
    register_prize: 'PrizeRegistered',
    remove_prize: 'PrizeRemoved',
    request_ticket: 'DrawRequested',
    set_ticket_price: 'PriceChanged',
    update_machine: 'PoolUpdated',
    withdraw_treasury: 'TreasuryWithdrawn',
  }).map(([name, event]) => [
    createHash('sha256')
      .update('global:' + name)
      .digest('hex')
      .slice(0, 16),
    event,
  ]),
);
const watched = new Set([marketProgram, gacha.address, inventory.address, nft.address, oracle, core]);
const fulfillTag = createHash('sha256').update('event:Fulfill').digest().subarray(0, 8);
const native: Payment = { mint: '11111111111111111111111111111111', amount: '0' };
export type Fact =
  | { kind: 'market'; event: MarketEvent }
  | { kind: 'paidConfig'; quoteSigner: string; treasury: string; pool: string }
  | { kind: 'machine'; event: MachineEvent }
  | { kind: 'initialize'; id: string; version: 'v2' | 'v3' }
  | { kind: 'seed'; pool: string; asset: string; serial: number; name: string }
  | {
      kind: 'request' | 'instant';
      id: string;
      pool: string;
      buyer: string;
      requestId: string;
      randomness: string | null;
      asset: string | null;
      payment: Payment;
    }
  | { kind: 'fulfill'; randomness: string; output: string }
  | { kind: 'settle'; id: string; asset: string }
  | { kind: 'owner'; asset: string; owner: string | null };

function instruction(program: string, accounts: string[], bytes: Buffer): Fact[] {
  if (program === core) {
    if (bytes[0] === 14 || bytes[0] === 12)
      return [{ kind: 'owner', asset: accounts[0], owner: bytes[0] === 12 ? null : accounts[4] }];
    return [];
  }
  if (program !== gacha.address && program !== inventory.address) return [];
  const v3 = program === inventory.address;
  const def = (v3 ? legacyInventory : gacha.instructions).find((i) =>
    bytes.subarray(0, 8).equals(Buffer.from(i.discriminator)),
  );
  if (!def && v3 && machineInstructions.has(bytes.subarray(0, 8).toString('hex'))) return [];
  if (!def) throw Error('Unknown instruction for ' + program + ' ' + bytes.subarray(0, 8).toString('hex'));
  function account(name: string) {
    const key = accounts[def!.accounts.findIndex((a) => a.name === name)];
    if (!key) throw Error('Missing account ' + name);
    return key;
  }
  switch (def.name) {
    case 'initialize':
      return [{ kind: 'initialize', id: account(v3 ? 'pool' : 'inventory'), version: v3 ? 'v3' : 'v2' }];
    case 'seed':
      return [
        {
          kind: 'seed',
          asset: account('asset'),
          pool: account('pool'),
          serial: bytes.readUInt8(8),
          name: bytes.toString('utf8', 13, 13 + bytes.readUInt32LE(9)),
        },
      ];
    case 'request':
    case 'draw':
    case 'draw_paid': {
      const paid = def.name === 'draw_paid' || (v3 && bytes.readUInt8(24) === 1);
      const quote = bytes.subarray(v3 ? 29 : 28);
      return [
        {
          kind: v3 ? 'request' : 'instant',
          id: account('receipt'),
          pool: account(v3 ? 'pool' : 'inventory'),
          buyer: account(def.name === 'draw' ? 'recipient' : 'buyer'),
          requestId: bytes.subarray(8, 24).toString('hex'),
          randomness: v3 ? account('randomness') : null,
          asset: v3 ? null : account('asset'),
          payment: paid
            ? { mint: bs58.encode(quote.subarray(72, 104)), amount: quote.readBigUInt64LE(104).toString() }
            : native,
        },
      ];
    }
    case 'settle':
      return [{ kind: 'settle', id: account('receipt'), asset: account('asset') }];
    case 'initialize_paid':
    case 'update_paid_config': {
      const pool = paidInventoryAddress.toBase58();
      const config: Fact = {
        kind: 'paidConfig',
        pool,
        quoteSigner: bs58.encode(bytes.subarray(8, 40)),
        treasury: bs58.encode(bytes.subarray(40, 72)),
      };
      return def.name === 'initialize_paid'
        ? [{ kind: 'initialize', id: account('inventory'), version: 'v2' }, config]
        : [config];
    }
    default:
      throw Error('Unhandled instruction ' + def.name);
  }
}

export type Interest = { prize: (id: string) => boolean; randomness: (id: string) => boolean };
export function decodeTransaction(input: unknown, known?: Interest): Fact[] {
  const tx = txSchema.parse(input);
  if (tx.meta.err !== null) return [];
  const addresses = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  if (!addresses.some((key) => watched.has(key))) return [];
  const inner = new Map((tx.meta.innerInstructions ?? []).map((i) => [i.index, i.instructions]));
  const instructions = tx.transaction.message.instructions.flatMap((i, n) => [i, ...(inner.get(n) ?? [])]);
  if (
    known &&
    tx.meta.innerInstructions &&
    !instructions.some((i) => {
      const program = addresses[i.programIdIndex];
      if (program === core) return known.prize(addresses[i.accounts[0]]);
      if (program === oracle) return i.accounts.length >= 4 && known.randomness(addresses[i.accounts[3]]);
      return (
        program === marketProgram ||
        program === gacha.address ||
        program === inventory.address ||
        program === nft.address
      );
    })
  )
    return [];
  const logs = tx.meta.logMessages;
  if (!logs || !tx.meta.innerInstructions || logs.some((line) => line === 'Log truncated'))
    throw Error('Incomplete RPC execution trace');
  type Action = () => Fact[];
  const frames: {
    program: string;
    actions: Action[];
    expected?: string;
    marketInstruction?: Buffer;
    emitted: string[];
  }[] = [];
  const committed: Action[] = [];
  let cursor = 0;
  for (const line of logs) {
    const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      const program = invoke[1];
      if (Number(invoke[2]) !== frames.length + 1) throw Error('Invalid invocation depth');
      // Native signature verifiers may execute without an invocation log.
      while (cursor < instructions.length && addresses[instructions[cursor].programIdIndex] !== program) {
        if (watched.has(addresses[instructions[cursor].programIdIndex])) throw Error('Missing invocation');
        cursor++;
      }
      const i = instructions[cursor++];
      if (!i) throw Error('RPC trace does not match instruction list');
      const bytes = watched.has(program) ? Buffer.from(bs58.decode(i.data)) : Buffer.alloc(0);
      frames.push({
        program,
        expected:
          program === inventory.address
            ? machineInstructions.get(bytes.subarray(0, 8).toString('hex'))
            : undefined,
        marketInstruction: program === marketProgram ? bytes : undefined,
        emitted: [],
        actions: watched.has(program)
          ? [
              () =>
                instruction(
                  program,
                  i.accounts.map((a) => addresses[a]),
                  bytes,
                ),
            ]
          : [],
      });
      continue;
    }
    const frame = frames.at(-1);
    if (!frame) continue;
    if (
      line === 'Program ' + frame.program + ' success' ||
      line.startsWith('Program ' + frame.program + ' failed:')
    ) {
      frames.pop();
      if (line.endsWith(' success')) {
        if (frame.marketInstruction)
          frame.actions.push(() => {
            const expected = expectedMarketEvents(frame.marketInstruction!);
            if (expected.join() !== frame.emitted.join()) throw Error('Incomplete marketplace events');
            return [];
          });
        if (frame.expected)
          frame.actions.push(() => {
            if (!frame.emitted.includes(frame.expected!))
              throw Error('Missing machine event ' + frame.expected);
            return [];
          });
        (frames.at(-1)?.actions ?? committed).push(...frame.actions);
      }
    } else if (frame.program === inventory.address && line.startsWith('Program data: ')) {
      frame.actions.push(() => {
        const event = decodeEvent(Buffer.from(line.slice(14), 'base64'));
        frame.emitted.push(event.kind);
        return [{ kind: 'machine', event }];
      });
    } else if (frame.program === marketProgram && line.startsWith('Program data: ')) {
      frame.actions.push(() => {
        const event = decodeMarketEvent(Buffer.from(line.slice(14), 'base64'));
        frame.emitted.push(event.kind);
        return [{ kind: 'market', event }];
      });
    } else if (frame.program === oracle && line.startsWith('Program data: ')) {
      frame.actions.push(() => {
        const bytes = Buffer.from(line.slice(14), 'base64');
        if (!bytes.subarray(0, 8).equals(fulfillTag)) return [];
        if (bytes.length !== 104) throw Error('Invalid ORAO fulfillment size');
        const [address] = PublicKey.findProgramAddressSync(
          [Buffer.from('orao-vrf-randomness-request'), bytes.subarray(8, 40)],
          oraoProgram,
        );
        return [
          { kind: 'fulfill', randomness: address.toBase58(), output: bytes.subarray(40).toString('hex') },
        ];
      });
    }
  }
  if (frames.length || instructions.slice(cursor).some((i) => watched.has(addresses[i.programIdIndex])))
    throw Error('Incomplete RPC invocation log');
  return committed.flatMap((run) => run());
}
