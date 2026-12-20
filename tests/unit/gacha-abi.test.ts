import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { Connection, PublicKey, SystemProgram } from '@solana/web3.js';
import idl from '../../client/idl/gacha.json';
import previousPathIdl from '../../client/idl/inventory_draw.json';
import { inventoryProgram } from '../../client/inventory-draw.mjs';
import {
  appendInventoryHash,
  assetAddress,
  closeFixedOracleRequestsInstruction,
  collectionAddress,
  encodeInventoryQuote,
  gachaProgram,
  machineAddress,
  machineOracle,
  machinePrize,
  machineTicket,
  magicResultAddress,
  oracleAddress,
  poolAddress,
  receiptAddress,
} from '../../client/gacha.mjs';

test('the Gacha IDL matches the pre-rename ABI', () => {
  const before = JSON.parse(
    execFileSync('git', ['show', '6ca5b81cb1bdcfb5d19df23de2a4baca67be1c31:client/idl/inventory_draw.json'], {
      encoding: 'utf8',
    }),
  );
  const existing = <T extends { name: string }>(entries: readonly T[]) =>
    entries.filter(
      (entry) =>
        !entry.name.startsWith('Ecvrf') &&
        !entry.name.endsWith('_ecvrf') &&
        entry.name !== 'close_fixed_oracle_requests',
    );
  expect({
    ...idl,
    metadata: { ...idl.metadata, name: 'inventory_draw' },
    instructions: existing(idl.instructions),
    accounts: existing(idl.accounts),
    events: existing(idl.events),
    types: existing(idl.types),
    errors: existing(idl.errors),
  }).toEqual(before);
  expect(previousPathIdl).toEqual({ ...idl, metadata: { ...idl.metadata, name: 'inventory_draw' } });
  expect(inventoryProgram.toBase58()).toBe(before.address);
});

test('fixed ORAO and MagicBlock closure is signed by the admin for the canonical fixed pool', async () => {
  const connection = new Connection('http://127.0.0.1:8899');
  const admin = new PublicKey(Buffer.alloc(32, 3));
  const close = await closeFixedOracleRequestsInstruction(connection, admin);
  expect(close.programId).toEqual(gachaProgram);
  expect(close.keys).toEqual([
    { pubkey: admin, isSigner: true, isWritable: true },
    { pubkey: poolAddress, isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ]);
});

test('existing Gacha addresses, ORAO seeds and signed quote bytes remain valid', () => {
  // These vectors were produced by the SDK at 6ca5b81, before the program rename.
  const buyer = new PublicKey(Buffer.alloc(32, 2));
  const requestId = Buffer.alloc(16, 5);
  const root = Buffer.alloc(32, 6);
  const receipt = receiptAddress(buyer, requestId);
  const machine = machineAddress(42n);
  const ticket = machineTicket(machine, buyer, requestId);
  const fixedOrao = oracleAddress(root, receipt);
  const machineOrao = machineOracle(ticket, 7n);
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([gachaProgram.toBytes()], loader);
  expect({
    program: gachaProgram.toBase58(),
    programData: programData.toBase58(),
    pool: poolAddress.toBase58(),
    collection: collectionAddress.toBase58(),
    asset: assetAddress(10).toBase58(),
    receipt: receipt.toBase58(),
    machine: machine.toBase58(),
    ticket: ticket.toBase58(),
    prize: machinePrize(machine, 3, 127).toBase58(),
    magicResult: magicResultAddress(ticket).toBase58(),
    fixedRandomness: fixedOrao.randomness.toBase58(),
    machineRandomness: machineOrao.randomness.toBase58(),
  }).toEqual({
    program: '23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf',
    programData: 'kPhuD7dnhfyWMHMxzdhdo325XcwxcFtvrrXmwxV2MhY',
    pool: 'EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr',
    collection: 'hMA9o44FaF1ZGfzDxFtkRXxnF2CqbLnNemVvKxx42Tr',
    asset: '29mfpyH4zepMQZPUDLTpHgguFDuYAVqPHvuHzYpM4hxP',
    receipt: 'DC6zsu534AkxkW4MXevVJopRbv8t6MmrPUQYa3Fg6Feh',
    machine: '5CrpwKWNMnKTheqzphnFkCLE4gp9SmYte4Gq5BdzZouz',
    ticket: 'EJLdEqFoJ1Zy4CasizSZcUCGfgysmAZd64iMaDZfDYRs',
    prize: '3NjqVvGGVK3MGRe1Pj4Z32EKQLELYwLW7yv55sFdabuF',
    magicResult: '8eWxCJZUXoWncpZffJCmNnXR6XNkJLnWAHkaAZBypmJF',
    fixedRandomness: '2VdAKiTmqUQXPRDjFwrZ1yDp6UUMB23xJFFt3jZZhnSS',
    machineRandomness: '8xhMVqmB3BpMbGzSMfauN2SyJa8kwvojubkfRR84qMSU',
  });
  expect(fixedOrao.seed.toString('hex')).toBe(
    'e20c3867fc34f08cdc663bf91a961608b0cd8390601a972d4c23ef44ce257647',
  );
  expect(machineOrao.seed.toString('hex')).toBe(
    '1a3ac1166afb40c7b464dd66c5000ebb09464c547f36f2690b19ed6c4726f6af',
  );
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
