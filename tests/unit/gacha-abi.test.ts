import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { PublicKey } from '@solana/web3.js';
import idl from '../../client/idl/gacha.json';
import previousPathIdl from '../../client/idl/inventory_draw.json';
import { inventoryProgram } from '../../client/inventory-draw.mjs';
import {
  appendInventoryHash,
  assetAddress,
  collectionAddress,
  encodeInventoryQuote,
  gachaProgram,
  machineAddress,
  machinePrize,
  machineTicket,
  poolAddress,
} from '../../client/gacha.mjs';

test('the Gacha ABI adds only the admission slot hash and its error to the LUS-97 baseline', () => {
  const before: typeof idl = JSON.parse(
    execFileSync('git', ['show', '43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25:client/idl/gacha.json'], {
      encoding: 'utf8',
    }),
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
  const { errors: oldErrors, ...baseline } = before;
  const expected: object = {
    ...baseline,
    instructions: surviving(before.instructions),
    accounts: surviving(before.accounts),
    events: surviving(before.events),
    types: withSlotHash,
  };
  expect<object>(abi).toEqual(expected);
  expect(errors).toEqual([
    ...surviving(oldErrors),
    { code: 7020, name: 'EntropyUnavailable', msg: 'The admission slot hash is unavailable' },
  ]);
  expect(previousPathIdl).toEqual({ ...idl, metadata: { ...idl.metadata, name: 'inventory_draw' } });
  expect(inventoryProgram.toBase58()).toBe(before.address);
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

test('retained Gacha addresses and signed quote bytes remain valid', () => {
  // These vectors were produced by the SDK at 6ca5b81, before the program rename.
  const buyer = new PublicKey(Buffer.alloc(32, 2));
  const requestId = Buffer.alloc(16, 5);
  const root = Buffer.alloc(32, 6);
  const machine = machineAddress(42n);
  const ticket = machineTicket(machine, buyer, requestId);
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([gachaProgram.toBytes()], loader);
  expect({
    program: gachaProgram.toBase58(),
    programData: programData.toBase58(),
    pool: poolAddress.toBase58(),
    collection: collectionAddress.toBase58(),
    asset: assetAddress(10).toBase58(),
    machine: machine.toBase58(),
    ticket: ticket.toBase58(),
    prize: machinePrize(machine, 3, 127).toBase58(),
  }).toEqual({
    program: '23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf',
    programData: 'kPhuD7dnhfyWMHMxzdhdo325XcwxcFtvrrXmwxV2MhY',
    pool: 'EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr',
    collection: 'hMA9o44FaF1ZGfzDxFtkRXxnF2CqbLnNemVvKxx42Tr',
    asset: '29mfpyH4zepMQZPUDLTpHgguFDuYAVqPHvuHzYpM4hxP',
    machine: '5CrpwKWNMnKTheqzphnFkCLE4gp9SmYte4Gq5BdzZouz',
    ticket: 'EJLdEqFoJ1Zy4CasizSZcUCGfgysmAZd64iMaDZfDYRs',
    prize: '3NjqVvGGVK3MGRe1Pj4Z32EKQLELYwLW7yv55sFdabuF',
  });
  expect(appendInventoryHash(root, 10, Buffer.alloc(32, 7)).toString('hex')).toBe(
    '83021a0035bd994b9d4b0803190485345b03bb271464e82f794dc984377f946a',
  );

  const mint = new PublicKey(Buffer.alloc(32, 3));
  const treasury = new PublicKey(Buffer.alloc(32, 4));
  expect(encodeInventoryQuote({ buyer, mint, treasury, amount: 999n, expiresAt: 123n, requestId })).toEqual(
    Buffer.concat([
      Buffer.from('LUSQUOTE'),
      Buffer.from('0fa01333f1ad7d0cc53e7f7038cd642fa74cf9228775ba9f598b4fbe66a9944c', 'hex'),
      Buffer.alloc(32, 2),
      Buffer.alloc(32, 3),
      Buffer.from('e703000000000000', 'hex'),
      Buffer.alloc(32, 4),
      Buffer.from('7b00000000000000', 'hex'),
      Buffer.alloc(16, 5),
    ]),
  );
});
