import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { Ed25519Program } from '@solana/web3.js';
import { z } from 'zod';
import gacha from '../client/idl/gacha.json';
import { coreProgram } from '../client/payments.mjs';
import { decodeEcvrfCloseEvent, ecvrfQuoteSignature } from '../client/gacha.mjs';
import { decodeEvent, type MachineEvent } from './events';

import { decodeMarketEvent, expectedMarketEvents, marketProgram, type MarketEvent } from './market-events';

const index = z.number().int().nonnegative();
const ix = z.object({
  programIdIndex: index,
  accounts: z.array(index),
  data: z.string(),
  stackHeight: index.nullish(),
});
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
const core = coreProgram.toBase58();
const poolInstructions = gacha.instructions.filter((i) => i.name === 'initialize' || i.name === 'seed');
const machineInstructions = new Map(
  Object.entries({
    configure_ecvrf: 'EcvrfConfigured',
    request_ecvrf: 'EcvrfBound',
    settle_ecvrf: 'EcvrfDelivered',
    refund_ecvrf: 'DrawRefunded',
    buyback: 'BuybackExecuted',
    claim_payment: 'PaymentClaimed',
    create_machine: 'PoolCreated',
    register_prize: 'PrizeRegistered',
    remove_prize: 'PrizeRemoved',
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
const watched = new Set([marketProgram, gacha.address, core]);
const closeTag = createHash('sha256').update('global:close_ecvrf_ticket').digest().subarray(0, 8);
/** Anchor ignores bytes after the arguments, so anyone can append some to a close. */
const isClose = (data: Buffer) => data.subarray(0, 8).equals(closeTag);
const eventCpiTag = Buffer.from('e445a52e51cb9a1d', 'hex');
export type Fact =
  | { kind: 'market'; event: MarketEvent }
  | { kind: 'machine'; event: Exclude<MachineEvent, { kind: 'EcvrfBound' }> }
  | {
      kind: 'ecvrfAdmission';
      event: Extract<MachineEvent, { kind: 'EcvrfBound' }>;
      quote: string;
      quoteSignature: string;
    }
  | { kind: 'initialize'; id: string }
  | { kind: 'seed'; pool: string; asset: string; serial: number; name: string }
  | { kind: 'owner'; asset: string; owner: string | null }
  | { kind: 'ecvrfClose'; id: string; buyer: string; returnedLamports: string };

function instruction(program: string, accounts: string[], bytes: Buffer): Fact[] {
  if (program === core) {
    if (bytes[0] === 14 || bytes[0] === 12)
      return [{ kind: 'owner', asset: accounts[0], owner: bytes[0] === 12 ? null : accounts[4] }];
    return [];
  }
  if (program !== gacha.address) return [];
  if (isClose(bytes) || bytes.subarray(0, 8).equals(eventCpiTag)) return [];
  const def = poolInstructions.find((i) => bytes.subarray(0, 8).equals(Buffer.from(i.discriminator)));
  if (!def && machineInstructions.has(bytes.subarray(0, 8).toString('hex'))) return [];
  if (!def) throw Error('Unknown instruction for ' + program + ' ' + bytes.subarray(0, 8).toString('hex'));
  function account(name: string) {
    const key = accounts[def!.accounts.findIndex((a) => a.name === name)];
    if (!key) throw Error('Missing account ' + name);
    return key;
  }
  switch (def.name) {
    case 'initialize':
      return [{ kind: 'initialize', id: account('pool') }];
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
    default:
      throw Error('Unhandled instruction ' + def.name);
  }
}

export type Interest = { prize: (id: string) => boolean };

type Instruction = z.infer<typeof ix>;
const traceInstruction = (ix: Instruction, addresses: string[]) => ({
  program: addresses[ix.programIdIndex],
  accounts: ix.accounts.map((index) => addresses[index]),
  data: Buffer.from(bs58.decode(ix.data)),
});

function closeFact(
  packet: ReturnType<typeof traceInstruction>,
  parent?: ReturnType<typeof traceInstruction>,
): Fact[] {
  const event = decodeEcvrfCloseEvent(packet, parent);
  return event
    ? [
        {
          kind: 'ecvrfClose',
          id: event.receipt.toBase58(),
          buyer: event.ticket.buyer.toBase58(),
          returnedLamports: event.returnedLamports.toString(),
        },
      ]
    : [];
}

function closuresWithoutLogs(top: Instruction[], inner: Map<number, Instruction[]>, addresses: string[]) {
  const facts: Fact[] = [];
  let closes = 0;
  for (const [index, ix] of top.entries()) {
    const stack = [traceInstruction(ix, addresses)];
    for (const [offset, step] of [ix, ...(inner.get(index) ?? [])].entries()) {
      const depth = offset === 0 ? 1 : step.stackHeight;
      if (!depth || depth > stack.length + 1) return null;
      const packet = traceInstruction(step, addresses);
      const parent = stack[depth - 2];
      stack.length = depth - 1;
      stack.push(packet);
      if (!watched.has(packet.program)) continue;
      if (packet.program !== gacha.address) return null;
      if (isClose(packet.data)) closes++;
      else {
        const decoded = closeFact(packet, parent);
        if (!decoded.length) return null;
        facts.push(...decoded);
      }
    }
  }
  // Any other watched instruction needs the complete log. The block will be retried at the same cursor.
  return closes > 0 && facts.length === closes ? facts : null;
}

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
  const top = tx.transaction.message.instructions;
  const instructions = top.flatMap((i, n) =>
    [i, ...(inner.get(n) ?? [])].map((ix) => ({ ...ix, parent: n })),
  );
  if (
    known &&
    tx.meta.innerInstructions &&
    !instructions.some((i) => {
      const program = addresses[i.programIdIndex];
      if (program === core) return known.prize(addresses[i.accounts[0]]);
      return program === marketProgram || program === gacha.address;
    })
  )
    return [];
  const logs = tx.meta.logMessages;
  if (!tx.meta.innerInstructions) throw Error('Incomplete RPC execution trace');
  if (!logs || logs.some((line) => line === 'Log truncated')) {
    const facts = closuresWithoutLogs(top, inner, addresses);
    if (facts) return facts;
    throw Error('Incomplete RPC execution trace');
  }
  type Action = () => Fact[];
  const frames: {
    program: string;
    instruction: ReturnType<typeof traceInstruction>;
    actions: Action[];
    expected?: string;
    marketInstruction?: Buffer;
    ecvrfQuote?: { quote: Buffer; verifier: Buffer };
    emitted: string[];
  }[] = [];
  const committed: Action[] = [];
  let cursor = 0;
  let closes = 0;
  let closeEvents = 0;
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
      const expected =
        program === gacha.address ? machineInstructions.get(bytes.subarray(0, 8).toString('hex')) : undefined;
      const predecessor = top[i.parent - 1];
      const trace = { program, accounts: i.accounts.map((a) => addresses[a]), data: bytes };
      const closed = program === gacha.address ? closeFact(trace, frames.at(-1)?.instruction) : [];
      if (program === gacha.address && isClose(bytes)) closes++;
      closeEvents += closed.length;
      frames.push({
        program,
        instruction: trace,
        expected,
        ecvrfQuote:
          expected === 'EcvrfBound' &&
          predecessor &&
          addresses[predecessor.programIdIndex] === Ed25519Program.programId.toBase58()
            ? {
                quote: bytes.subarray(60, 60 + bytes.readUInt32LE(56)),
                verifier: Buffer.from(bs58.decode(predecessor.data)),
              }
            : undefined,
        marketInstruction: program === marketProgram ? bytes : undefined,
        emitted: [],
        actions: watched.has(program)
          ? [
              () => [
                ...instruction(
                  program,
                  i.accounts.map((a) => addresses[a]),
                  bytes,
                ),
                ...closed,
              ],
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
            if (frame.expected === 'EcvrfBound' && frame.emitted.join() !== 'DrawRequested,EcvrfBound')
              throw Error('Incomplete ECVRF admission events');
            if (!frame.emitted.includes(frame.expected!))
              throw Error('Missing machine event ' + frame.expected);
            return [];
          });
        (frames.at(-1)?.actions ?? committed).push(...frame.actions);
      }
    } else if (frame.program === gacha.address && line.startsWith('Program data: ')) {
      frame.actions.push(() => {
        const event = decodeEvent(Buffer.from(line.slice(14), 'base64'));
        frame.emitted.push(event.kind);
        if (event.kind === 'EcvrfBound') {
          if (!frame.ecvrfQuote) throw Error('Missing ECVRF purchase quote');
          const { quote, verifier } = frame.ecvrfQuote;
          const quoteSignature = ecvrfQuoteSignature(verifier, quote, bs58.decode(event.quoteSigner));
          return [
            {
              kind: 'ecvrfAdmission',
              event,
              quote: quote.toString('hex'),
              quoteSignature: quoteSignature.toString('hex'),
            },
          ];
        }
        return [{ kind: 'machine', event }];
      });
    } else if (frame.program === marketProgram && line.startsWith('Program data: ')) {
      frame.actions.push(() => {
        const event = decodeMarketEvent(Buffer.from(line.slice(14), 'base64'));
        frame.emitted.push(event.kind);
        return [{ kind: 'market', event }];
      });
    }
  }
  if (frames.length || instructions.slice(cursor).some((i) => watched.has(addresses[i.programIdIndex])))
    throw Error('Incomplete RPC invocation log');
  if (closeEvents !== closes) throw Error('Missing ECVRF close event');
  return committed.flatMap((run) => run());
}
