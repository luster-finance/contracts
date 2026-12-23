import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import idl from '../../client/idl/gacha.json';
import {
  appendInventoryHash,
  assetAddress,
  collectionAddress,
  encodeInventoryQuote,
  encodeTimedRequestId,
  gachaProgram,
  machineAddress,
  machinePrize,
  machineTicket,
  poolAddress,
} from '../../client/gacha.mjs';

const recordedProgram = '23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf';

test('the Gacha ABI preserves the surviving LUS-97 interfaces', () => {
  const before: typeof idl = JSON.parse(
    execFileSync('git', ['show', '43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25:client/idl/gacha.json'], {
      encoding: 'utf8',
    }).replaceAll(recordedProgram, idl.address),
  );
  const removed = new Set([
    'close_fixed_oracle_requests',
    'fulfill_magic_ticket',
    'fulfill_ticket',
    'record_magic',
    'refund_magic',
    'refund_ticket',
    'request',
    'request_magic',
    'request_ticket',
    'settle',
    'settle_magic',
    'FulfilledRequest',
    'MagicBound',
    'MagicDelivery',
    'MagicFixedSettled',
    'MagicResult',
    'MissingPaidAccount',
    'OraclePending',
    'PendingRequest',
    'RandomnessResponse',
    'RandomnessV2',
    'Receipt',
    'RequestAccount',
  ]);
  const surviving = <T extends { name: string }>(entries: T[]) =>
    entries.filter((entry) => !removed.has(entry.name));
  const slotHash = { name: 'slot_hash', type: { array: ['u8', 32] } };
  const withSlotHash = surviving(before.types).map((entry) =>
    ['EcvrfDelivered', 'EcvrfSettlement'].includes(entry.name)
      ? { ...entry, type: { ...entry.type, fields: [...(entry.type.fields ?? []), slotHash] } }
      : entry,
  );

  const { errors, ...abi } = idl;
  const close = abi.instructions.find((entry) => entry.name === 'close_ecvrf_ticket');
  expect(close?.accounts.map(({ name }) => name)).toEqual([
    'receipt',
    'record',
    'buyer',
    'event_authority',
    'program',
  ]);
  expect(close?.discriminator).toEqual([
    ...createHash('sha256').update('global:close_ecvrf_ticket').digest().subarray(0, 8),
  ]);
  const closedEvent = abi.events.find((entry) => entry.name === 'EcvrfTicketClosed');
  expect(closedEvent?.discriminator).toEqual([
    ...createHash('sha256').update('event:EcvrfTicketClosed').digest().subarray(0, 8),
  ]);
  const closedType = abi.types.find((entry) => entry.name === 'EcvrfTicketClosed');
  expect(closedType?.type).toEqual({
    kind: 'struct',
    fields: [
      { name: 'version', type: 'u8' },
      { name: 'ticket_data', type: 'bytes' },
      { name: 'record_data', type: 'bytes' },
      { name: 'returned_lamports', type: 'u64' },
    ],
  });
  const { errors: oldErrors, ...baseline } = before;
  const expected: object = {
    ...baseline,
    instructions: [...surviving(before.instructions), close].sort((a, b) => a!.name.localeCompare(b!.name)),
    accounts: surviving(before.accounts),
    events: [...surviving(before.events), closedEvent].sort((a, b) => a!.name.localeCompare(b!.name)),
    types: [...withSlotHash, closedType].sort((a, b) => a!.name.localeCompare(b!.name)),
  };
  expect<object>(abi).toEqual(expected);
  expect(errors).toEqual([
    ...surviving(oldErrors),
    { code: 7020, name: 'EntropyUnavailable', msg: 'The admission slot hash is unavailable' },
    { code: 7021, name: 'InvalidRequestId', msg: 'The request ID does not encode the quote expiry' },
    {
      code: 7022,
      name: 'QuoteTtlTooLong',
      msg: 'The quote expires more than one hour from the current chain time',
    },
    { code: 7023, name: 'CloseNotReady', msg: 'The ticket is still within its closing grace period' },
  ]);
});

test('settlement takes no sysvar account, so a caller cannot supply the slot hash', () => {
  const settle = idl.instructions.find((instruction) => instruction.name === 'settle_ecvrf')!;
  type Account = { name: string; address?: string };
  const accounts: Account[] = settle.accounts.flatMap((entry): Account[] =>
    'accounts' in entry ? (entry.accounts ?? []) : [entry],
  );
  expect(accounts.map(({ name }) => name)).toEqual([
    'payer',
    'receipt',
    'record',
    'buyer',
    'inventory',
    'machine',
    'prize',
    'rent_payer',
    'asset',
    'core_program',
    'collection',
    'system_program',
  ]);
  expect(accounts.filter(({ address }) => address?.startsWith('Sysvar'))).toEqual([]);
});

test('Gacha addresses and signed quote bytes follow the published seeds', () => {
  // The seeds are spelled out here, so a change in the SDK fails whichever program ID is built.
  const buyer = new PublicKey(Buffer.alloc(32, 2));
  const requestId = Buffer.alloc(16, 5);
  const root = Buffer.alloc(32, 6);
  const machine = machineAddress(42n);
  const ticket = machineTicket(machine, buyer, requestId);
  const program = new PublicKey(idl.address);
  const pda = (...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, program)[0].toBase58();
  const text = (seed: string) => Buffer.from(seed);
  expect({
    program: gachaProgram.toBase58(),
    pool: poolAddress.toBase58(),
    collection: collectionAddress.toBase58(),
    asset: assetAddress(10).toBase58(),
    machine: machine.toBase58(),
    ticket: ticket.toBase58(),
    prize: machinePrize(machine, 3, 127).toBase58(),
  }).toEqual({
    program: idl.address,
    pool: pda(text('pool')),
    collection: pda(text('collection')),
    asset: pda(text('coin'), Uint8Array.of(10)),
    machine: pda(text('machine'), Uint8Array.of(42, 0, 0, 0, 0, 0, 0, 0)),
    ticket: pda(text('ticket'), machine.toBytes(), buyer.toBytes(), requestId),
    prize: pda(text('prize'), machine.toBytes(), Uint8Array.of(3), Uint8Array.of(127)),
  });
  const metadataHash = Buffer.alloc(32, 7);
  expect(appendInventoryHash(root, 10, metadataHash).toString('hex')).toBe(
    createHash('sha256')
      .update('luster-inventory/inventory')
      .update(root)
      .update(Uint8Array.of(10))
      .update(assetAddress(10).toBytes())
      .update(metadataHash)
      .digest('hex'),
  );

  const mint = new PublicKey(Buffer.alloc(32, 3));
  const treasury = new PublicKey(Buffer.alloc(32, 4));
  expect(encodeInventoryQuote({ buyer, mint, treasury, amount: 999n, expiresAt: 123n, requestId })).toEqual(
    Buffer.concat([
      Buffer.from('LUSQUOTE'),
      program.toBytes(),
      Buffer.alloc(32, 2),
      Buffer.alloc(32, 3),
      Buffer.from('e703000000000000', 'hex'),
      Buffer.alloc(32, 4),
      Buffer.from('7b00000000000000', 'hex'),
      Buffer.alloc(16, 5),
    ]),
  );
});

test('a timed request ID starts with the quote expiry as a little-endian i64', () => {
  const random = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  for (const expiresAt of [2_000_000_000, 2_000_000_000n, -1n]) {
    const id = encodeTimedRequestId(expiresAt, random);
    expect(id).toHaveLength(16);
    expect(id.readBigInt64LE(0)).toBe(BigInt(expiresAt));
    expect(id.subarray(8)).toEqual(Buffer.from(random));
  }
  const quote = encodeInventoryQuote({
    buyer: PublicKey.default,
    mint: PublicKey.default,
    treasury: PublicKey.default,
    amount: 1n,
    expiresAt: 2_000_000_000n,
    requestId: Buffer.alloc(16),
  });
  // Gacha compares these bytes of the quote with the start of the request ID.
  expect(encodeTimedRequestId(2_000_000_000n, random).subarray(0, 8)).toEqual(
    Buffer.from(quote).subarray(144, 152),
  );
  for (const length of [7, 9, 16])
    expect(() => encodeTimedRequestId(1n, new Uint8Array(length))).toThrow('eight random request bytes');
  for (const inexact of [1.5, 2 ** 53, Number.NaN])
    expect(() => encodeTimedRequestId(inexact, random)).toThrow('exact Unix timestamp');
  expect(() => encodeTimedRequestId(1n << 63n, random)).toThrow(RangeError);
});
