import { expect, test } from 'bun:test';
import {
  Keypair,
  SystemProgram,
  Transaction,
  type Connection,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  checkDeployBudget,
  checkHandover,
  deployFees,
  devnetApproval,
  handoverInstruction,
  readBuffer,
  upgradePeakCosts,
  LOADER,
  MAX_DEPLOY_FEES,
  MAX_PROGRAM_COST,
} from './deploy-gacha.ts';
import { poolCost } from './gacha-pool.ts';

test('upgrade reserves a 37-byte buffer and checks the immediate recovery peak', () => {
  const rent = (dataLength: number) => (128 + dataLength) * 2_575;
  const costs = upgradePeakCosts(1_700_853_043, 555_576, 565_816, 560_576, rent);
  expect(costs.upgrade.buffer).toBe(rent(565_816 + 37));
  expect(costs.upgrade.spill).toBe(rent(555_576 + 37));
  expect(costs.recovery.spill).toBe(rent(560_576 + 37) + rent(565_816) - rent(560_576));
  expect(costs.recovery.peak).toBe(
    costs.upgrade.after + costs.recovery.buffer + costs.recovery.fees + 6_000_000,
  );
  expect(costs.recovery.peak).toBeLessThan(3_300_000_000);
  expect(upgradePeakCosts(1_700_853_043, 555_576, 595_576, 595_576, rent).recovery.peak).toBeGreaterThan(
    3_300_000_000,
  );
});

const [admin, program, other] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const blockhash = Keypair.generate().publicKey.toBase58();

function signed(instructions: TransactionInstruction[], signers: Keypair[], feePayer = signers[0]) {
  const transaction = new Transaction({ feePayer: feePayer.publicKey, blockhash, lastValidBlockHeight: 1 });
  transaction.add(...instructions);
  transaction.sign(...signers);
  return transaction.serialize({ requireAllSignatures: false });
}
const check = (raw: Uint8Array) => () => checkHandover(raw, program.publicKey, admin.publicKey);
const handover = handoverInstruction(program.publicKey, admin.publicKey);

test('the handover is accepted only when it gives this program to the admin', () => {
  check(signed([handover], [admin, program]))();

  const toOther = handoverInstruction(program.publicKey, other.publicKey);
  expect(check(signed([toOther], [admin, program, other]))).toThrow('new authority');
  const fromOther = handoverInstruction(other.publicKey, admin.publicKey);
  expect(check(signed([fromOther], [admin, other]))).toThrow('current authority');
  expect(check(signed([handover], [other, program, admin]))).toThrow('another fee payer');
});

test('the handover rejects another instruction, opcode or program', () => {
  const transfer = SystemProgram.transfer({
    fromPubkey: admin.publicKey,
    toPubkey: other.publicKey,
    lamports: 1,
  });
  expect(check(signed([handover, transfer], [admin, program]))).toThrow('one instruction');
  expect(check(signed([transfer], [admin]))).toThrow('another program');
  // SetAuthority accepts a new authority that did not sign.
  handover.data = Buffer.from([4, 0, 0, 0]);
  expect(check(signed([handover], [admin, program]))).toThrow('not SetAuthorityChecked');
  handover.data = Buffer.from([7, 0, 0, 0]);
});

test('the handover rejects a missing signature', () => {
  const transaction = new Transaction({ feePayer: admin.publicKey, blockhash, lastValidBlockHeight: 1 });
  transaction.add(handover);
  transaction.partialSign(admin);
  expect(check(transaction.serialize({ requireAllSignatures: false }))).toThrow('invalid signature');
});

test('the fee estimate counts missing writes and the writes that already landed', () => {
  const binary = Buffer.alloc(864 * 3 + 1, 1);
  const none = deployFees(binary, null, 0);
  const half = Buffer.alloc(binary.length);
  binary.copy(half, 0, 0, 864 * 2);
  const write = deployFees(binary, null, 1) - none;
  expect(none - deployFees(binary, binary, 0)).toBe(4 * write);
  expect(deployFees(binary, half, 2)).toBe(none);
});

test('a deployment above a limit is refused', () => {
  const allowed = { fees: MAX_DEPLOY_FEES, cost: MAX_PROGRAM_COST, available: MAX_PROGRAM_COST + 1 };
  checkDeployBudget(allowed);
  expect(() => checkDeployBudget({ ...allowed, fees: allowed.fees + 1 })).toThrow('fees would exceed');
  expect(() => checkDeployBudget({ ...allowed, cost: allowed.cost + 1 })).toThrow('cost would exceed');
  expect(() => checkDeployBudget({ ...allowed, available: allowed.cost })).toThrow('cannot cover');
});

test('the largest program leaves room for the pool and stage 2 in the approved total', () => {
  const cost = (bytes: number) => {
    const rent = (173 + bytes) * 2_575 + 422_300;
    return rent + deployFees(Buffer.alloc(bytes), null, 0);
  };
  const stage2 = 520_000 + 834_600 + 50_005_000;
  expect(MAX_PROGRAM_COST + 370_000_000 + stage2).toBe(2_400_000_000);
  expect(cost(764_599)).toBeLessThanOrEqual(MAX_PROGRAM_COST);
  expect(cost(764_600)).toBeGreaterThan(MAX_PROGRAM_COST);
});

test('Devnet needs an approved hash and has one fixed program and admin', () => {
  expect(() => devnetApproval()).toThrow('approved SHA-256');
  expect(() => devnetApproval('AB'.repeat(32))).toThrow('approved SHA-256');
  const { program: id, admin: payer } = devnetApproval('ab'.repeat(32));
  expect(id.toBase58()).toBe('GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6');
  expect(payer.toBase58()).toBe('2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo');
});

test('the recovery approval selects the recovery ELF', () => {
  const sha = 'ab'.repeat(32);
  expect(devnetApproval(sha, 'normal').binary).toBe('target/deploy/gacha.so');
  expect(devnetApproval(sha, 'recovery').binary).toBe('target/deploy/gacha-recovery.so');
});

test('an upgrade buffer must be owned by the loader and assigned to the approved authority', async () => {
  const data = Buffer.alloc(37);
  data.writeUInt32LE(1);
  data[4] = 1;
  other.publicKey.toBuffer().copy(data, 5);
  const account = { data, owner: LOADER, lamports: 1_000_000 };
  const connection = { getAccountInfo: async () => account } as unknown as Connection;
  await expect(readBuffer(connection, program.publicKey, admin.publicKey)).rejects.toThrow(
    'another authority',
  );
  expect((await readBuffer(connection, program.publicKey, other.publicKey))?.lamports).toBe(account.lamports);
  account.owner = SystemProgram.programId;
  await expect(readBuffer(connection, program.publicKey, other.publicKey)).rejects.toThrow('not a buffer');
});

test('the pool cost covers what is missing', () => {
  const coins = Array.from({ length: 7 }, (_, i) => ({
    serial: i + 1,
    name: 'n'.repeat(10),
    uri: 'u'.repeat(15),
    metadataSha256: '',
  }));
  const plan = { collection: { name: 'c', uri: 'd' }, coins };
  const rent = (bytes: number) => bytes;
  const coin = 100 + 1_500_000;
  const total = 3_294 + 51 + 5_000 + 7 * coin + 2 * 5_000;
  expect(poolCost(plan, null, rent)).toEqual({ total, remaining: total });
  expect(poolCost(plan, 5, rent)).toEqual({ total, remaining: 2 * coin + 5_000 });
  expect(poolCost(plan, 7, rent)).toEqual({ total, remaining: 0 });
});
