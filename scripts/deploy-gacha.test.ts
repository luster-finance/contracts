import { afterAll, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  type Connection,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  applyUpgrade,
  checkDeployBudget,
  checkHandover,
  CLI_VERSION,
  cumulativeSpend,
  deployFees,
  devnetApproval,
  handoverInstruction,
  readBuffer,
  recoverUpgradeBuffer,
  upgradePeakCosts,
  writeUpgradeBuffer,
  LOADER,
  MAX_DEPLOY_FEES,
  MAX_PROGRAM_COST,
  MAX_UPGRADE_TOTAL,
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

test('the actual LUS-190 costs leave room for the update and an immediate recovery', () => {
  const rent = (dataLength: number) => (128 + dataLength) * 2_575;
  const costs = upgradePeakCosts(1_727_622_843, 555_576, 569_824, 558_392, rent);
  expect(costs.upgrade.peak).toBe(3_202_160_275);
  expect(costs.recovery.peak).toBe(3_221_796_530);
  expect(MAX_UPGRADE_TOTAL - costs.recovery.peak).toBe(78_203_470);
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

const retired = 'd499659a6b32b78753c0efb525b1decda03c37df586aad8d3e044112f3b9b407';
// The key files do not exist, so a request that is not refused fails with another message.
const request = {
  ...devnetApproval('ab'.repeat(32)),
  rpc: 'http://127.0.0.1:1',
  authorityKey: 'no-authority.json',
  bufferKey: 'no-buffer.json',
  previousSha256: 'cd'.repeat(32),
  spent: 1_727_622_843,
  recovery: { binary: 'target/deploy/gacha-recovery.so', sha256: 'ef'.repeat(32) },
};

test.each([
  ['write-upgrade-buffer', writeUpgradeBuffer],
  ['upgrade', applyUpgrade],
])('%s refuses the build before LUS-162 and a spend below the recorded one', async (_, run) => {
  await expect(run(request)).rejects.toThrow('keypair file is missing');
  await expect(run({ ...request, previousSha256: retired })).rejects.toThrow('keypair file is missing');
  await expect(run({ ...request, sha256: retired })).rejects.toThrow('must not be installed again');
  const recovery = { ...request.recovery, sha256: retired };
  await expect(run({ ...request, recovery })).rejects.toThrow('must not be installed again');
  await expect(run({ ...request, spent: 1_727_622_842 })).rejects.toThrow('at least 1727622843');
});

test('the cumulative spend follows the admin balance and leaves out the open buffer', () => {
  const recorded = { spent: 1_727_622_843, balance: 13_000_000_000 };
  const buffer = 1_467_721_675;
  const spend = (paid: number, open = 0) => cumulativeSpend(recorded, recorded.balance - paid - open, open);
  expect(spend(0)).toBe(1_727_622_843);
  expect(spend(6_600_000, buffer)).toBe(1_734_222_843);
  // A buffer that is not selected counts as spent.
  expect(spend(buffer)).toBe(1_727_622_843 + buffer);
  // A later record replaces both values. A record from before the LUS-190 costs is refused.
  expect(cumulativeSpend({ spent: 1_730_000_000, balance: 12_990_000_000 }, 12_985_000_000, 0)).toBe(
    1_735_000_000,
  );
  expect(() => cumulativeSpend({ spent: 1_713_553_043, balance: 13_296_046_983 }, 13_000_000_000, 0)).toThrow(
    'at least 1727622843',
  );
});

test('the cumulative spend stops when the admin holds more than the recorded balance', () => {
  const spent = 1_727_622_843;
  const balance = 13_000_000_000;
  const buffer = 1_467_721_675;
  // The recorded balance lacks its last digit.
  expect(() => cumulativeSpend({ spent, balance: 1_300_000_000 }, balance, 0)).toThrow(
    'hold 13000000000 lamports, 11700000000 more than the recorded balance 1300000000',
  );
  // The pair was taken while the buffer of another key was open. It is selected later, or it was recovered.
  const open = { spent, balance: balance - buffer };
  expect(() => cumulativeSpend(open, balance - buffer, buffer)).toThrow('1467721675 more than');
  expect(() => cumulativeSpend(open, balance - 5_000, 0)).toThrow('1467716675 more than');
  // With the lamports of that buffer in the recorded balance, only the fee counts.
  expect(cumulativeSpend({ spent, balance: open.balance + buffer }, balance - 5_000, 0)).toBe(spent + 5_000);
});

test('one pair stays valid until the recovery build runs', () => {
  const rent = (dataLength: number) => (128 + dataLength) * 2_575;
  const data = (size: number) => rent(size + 45);
  const [old, normal, recovery] = [555_576, 569_824, 558_392];
  const recorded = { spent: 1_727_622_843, balance: 13_000_000_000 };
  let admin = recorded.balance;
  let spent = recorded.spent;
  const step = (change: number, buffer: number) => {
    admin += change;
    const next = cumulativeSpend(recorded, admin, buffer);
    expect(next).toBe(recorded.spent + recorded.balance - admin - buffer);
    spent = next;
  };
  const write = 3_000_000;
  const buffers = [rent(normal + 37), rent(recovery + 37)];
  step(-buffers[0] - write, buffers[0]);
  // Recover the buffer and write it again.
  step(buffers[0] - 5_000, 0);
  step(-buffers[0] - write, buffers[0]);
  // The upgrade consumes the buffer and returns the rent of the old build.
  step(buffers[0] + data(old) - data(normal) - 5_000, 0);
  // The buffer of the recovery build is recovered after the update, then written again.
  step(-buffers[1] - write, buffers[1]);
  step(buffers[1] - 5_000, 0);
  step(-buffers[1] - write, buffers[1]);
  // The recovery build is smaller, so this upgrade returns more than it uses.
  const before = admin + buffers[1];
  step(buffers[1] + data(normal) - data(recovery) - 5_000, 0);
  expect(admin).toBeGreaterThan(before);
  expect(spent).toBe(recorded.spent + data(recovery) - data(old) + 4 * write + 4 * 5_000);
});

const scratch = mkdtempSync(join(tmpdir(), 'deploy-gacha-'));
afterAll(() => rmSync(scratch, { recursive: true }));

/** Run the recovery against a fake RPC and a fake CLI. `appears` is the finalized slot of a late buffer. */
async function recover(appears: number | null, history: string[] = [], closeExitCode = 0) {
  const closed = join(scratch, `closed-${Bun.randomUUIDv7()}`);
  const cli = join(scratch, 'solana');
  writeFileSync(
    cli,
    `#!/bin/sh\ncase "$*" in *close*) : > '${closed}'; exit ${closeExitCode};; *) echo solana-cli ${CLI_VERSION};; esac\n`,
  );
  chmodSync(cli, 0o755);
  const [authorityKey, bufferKey] = [admin, other].map((key, i) => {
    const path = join(scratch, `${i}.json`);
    writeFileSync(path, JSON.stringify([...key.secretKey]), { mode: 0o600 });
    return path;
  });
  const [dataAddress] = PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER);
  const account = (data: Buffer, executable = false) => ({
    data: [data.toString('base64'), 'base64'],
    owner: LOADER.toBase58(),
    lamports: 1_000_000,
    executable,
    rentEpoch: 0,
    space: data.length,
  });
  const programData = Buffer.alloc(46);
  programData.writeUInt32LE(3);
  programData[12] = 1;
  admin.publicKey.toBuffer().copy(programData, 13);
  const buffer = Buffer.alloc(38);
  buffer.writeUInt32LE(1);
  buffer[4] = 1;
  admin.publicKey.toBuffer().copy(buffer, 5);
  const slot = 500;
  const exists = (minContextSlot = 0) => appears !== null && minContextSlot >= appears && !existsSync(closed);
  let landed = false;
  const waits: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(incoming) {
      const { id, method, params } = (await incoming.json()) as {
        id: string;
        method: string;
        params: never[];
      };
      const options = params.at(-1) as { commitment?: string; minContextSlot?: number } | undefined;
      const withContext = (value: unknown) => ({ context: { slot }, value });
      const answer = () => {
        switch (method) {
          case 'getGenesisHash':
            return blockhash;
          case 'getSlot':
            return slot;
          case 'getBlockHeight':
            waits.push(options!.commitment!);
            // The finalized height has to pass 100 + 150.
            return options!.commitment === 'confirmed' ? 100 : 248 + waits.length;
          case 'getMultipleAccounts':
            expect(params[0]).toEqual([program.publicKey.toBase58(), dataAddress.toBase58()] as never);
            return withContext([account(Buffer.alloc(36), true), account(programData)]);
          case 'getAccountInfo':
            landed ||= exists(options!.minContextSlot);
            return withContext(landed && !existsSync(closed) ? account(buffer) : null);
          case 'getSignaturesForAddress':
            return history.map((signature) => ({ signature, slot, err: null, memo: null, blockTime: null }));
        }
        throw new Error(`Unexpected ${method}`);
      };
      return Response.json({ jsonrpc: '2.0', id, result: answer() });
    },
  });
  const path = process.env.PATH;
  process.env.PATH = `${scratch}:${path}`;
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const error = await recoverUpgradeBuffer({
      rpc: server.url.href,
      genesisHash: blockhash,
      admin: admin.publicKey,
      program: program.publicKey,
      authorityKey,
      bufferKey,
    }).then(
      () => null,
      (reason: Error) => reason.message,
    );
    const output = log.mock.calls.map((row) => row.join(' ')).join('\n');
    return { error, output, waits, closed: existsSync(closed) };
  } finally {
    log.mockRestore();
    process.env.PATH = path;
    server.stop(true);
  }
}

const bufferAddress = other.publicKey.toBase58();

test('the recovery fails with the address and the latest transaction if the buffer does not exist', async () => {
  const closedBefore = await recover(null, ['latest', 'older']);
  expect(closedBefore.output).toContain(`Buffer address ${bufferAddress}`);
  expect(closedBefore.error).toBe(
    `Buffer ${bufferAddress} does not exist. Its latest transaction is latest. Nothing was recovered`,
  );
  // The height is read until no transaction of an earlier attempt can land: 250 is not enough.
  expect(closedBefore.waits).toEqual(['confirmed', 'finalized', 'finalized']);
  expect((await recover(null)).error).toContain('It has no transaction');
});

test('the recovery returns a buffer that lands late and one that exists', async () => {
  const late = await recover(500);
  expect(late).toMatchObject({ error: null, closed: true });
  expect(late.output).toContain(`Recovered buffer ${bufferAddress} lamports 1000000`);
  const present = await recover(0);
  expect(present).toMatchObject({ error: null, closed: true, waits: [] });
});

test('a buffer that is gone after a failed close is not reported as recovered', async () => {
  const result = await recover(0, ['upgrade'], 1);
  expect(result.closed).toBe(true);
  expect(result.output).not.toContain('Recovered buffer');
  expect(result.error).toContain(`Buffer ${bufferAddress} is gone, but the close command failed`);
  expect(result.error).toContain('Its latest transaction is upgrade');
  // The program in the fake RPC is one zero byte.
  expect(result.error).toContain(
    'The program now has SHA-256 6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d, installed in slot 0',
  );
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
