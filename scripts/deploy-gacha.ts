import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import clusters from '../client/clusters.json' with { type: 'json' };
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { devnetPayer } from './devnet-payer.ts';

export const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const CLI_VERSION = '4.4.2';
export const DEVNET_ADMIN = new PublicKey('2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo');
export const DEVNET_PROGRAM = new PublicKey('GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6');

const SET_AUTHORITY_CHECKED = Buffer.from([7, 0, 0, 0]);
const BUFFER_HEADER = 37;
const PROGRAM_SIZE = 36;
const PROGRAM_DATA_HEADER = 45;

// A write is signed by the fee payer and the program key, which leaves 864 bytes of program per transaction.
const WRITE_BYTES = 864;
const WRITE_FEE = 10_054;
const OTHER_FEES = 30_117;
/** Stop before sending when the writes that landed and those still missing would cost more than this. */
export const MAX_DEPLOY_FEES = 10_000_000;
/** The highest estimate for the pool, its collection and 100 coins. */
export const MAX_POOL_COST = 370_000_000;
/** The key registration, the top-up of the settlement worker and the funding of the trial wallet. */
const STAGE_2_COST = 51_359_600;
/** The approved total, less the pool and stage 2. */
export const MAX_PROGRAM_COST = 2_400_000_000 - MAX_POOL_COST - STAGE_2_COST;
export const MAX_UPGRADE_TOTAL = 3_300_000_000;
/** The build before LUS-162. It would let a closed ticket be created again, so it cannot be installed any more. */
const RETIRED_SHA256 = 'd499659a6b32b78753c0efb525b1decda03c37df586aad8d3e044112f3b9b407';
/** The Devnet spend after the LUS-190 trial, with its actual costs (2026-12-24). */
export const MIN_UPGRADE_SPEND = 1_727_622_843;
const UPGRADE_OPERATIONS = 150_000;
const RECOVERY_TRIAL_RESERVE = 6_000_000;
const PRIORITY_FEE = '20000';
const SIGN_ATTEMPTS = '30';
const CLI_TIMEOUT_MS = 45 * 60_000;
/** A transaction cannot land after its blockhash is this many blocks old. */
const BLOCKHASH_BLOCKS = 150;

export interface Approval {
  rpc: string;
  genesisHash: string;
  /** Pays for the deployment and receives the upgrade authority. */
  admin: PublicKey;
  binary: string;
  /** SHA-256 of the approved build, in lowercase hex. */
  sha256: string;
}
export interface Target extends Approval {
  /** Keypair file of the program ID. It is also the upgrade authority until the handover. */
  programKey: string;
  /** Keypair file of the buffer. Keep it until the deployment is verified, because a resume needs it. */
  bufferKey: string;
  /** Only the localnet test sets it, because rent costs more there. The limit is MAX_PROGRAM_COST. */
  costLimit?: number;
}

interface GachaDeployment extends Pick<Approval, 'rpc' | 'genesisHash' | 'admin'> {
  program: PublicKey;
}

interface UpgradeBufferTarget extends GachaDeployment {
  authorityKey: string;
  bufferKey: string;
}

export interface UpgradeTarget extends Approval, UpgradeBufferTarget {
  previousSha256: string;
  /** Prior cumulative Devnet spend, including any failed writes that have already been paid. */
  spent: number;
  /** Also reserve an immediate recovery when staging the normal update. */
  recovery?: { binary: string; sha256: string };
  /** Local validators have a different rent schedule. */
  totalLimit?: number;
}

const releaseBinaries = { normal: 'target/deploy/gacha.so', recovery: 'target/deploy/gacha-recovery.so' };
type ReleaseKind = keyof typeof releaseBinaries;

function devnetGacha(): GachaDeployment {
  assert.equal(idl.address, DEVNET_PROGRAM.toBase58(), 'The client IDL names another program');
  return {
    rpc: clusters.devnet.rpc,
    genesisHash: clusters.devnet.genesisHash,
    admin: DEVNET_ADMIN,
    program: DEVNET_PROGRAM,
  };
}

function releaseApproval(target: GachaDeployment, approvedSha256: string, kind: ReleaseKind) {
  assert.match(approvedSha256, /^[0-9a-f]{64}$/, 'Pass the approved SHA-256 of the Gacha ELF');
  return { ...target, binary: releaseBinaries[kind], sha256: approvedSha256 };
}

/** The only Devnet target of the deployment and of the pool. */
export function devnetApproval(approvedSha256 = '', kind: ReleaseKind = 'normal') {
  return releaseApproval(devnetGacha(), approvedSha256, kind);
}

function readKey(path: string): Keypair {
  let mode: number;
  let key: Keypair;
  try {
    mode = statSync(path).mode;
    key = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
  } catch {
    throw new Error('A keypair file is missing or is not a Solana keypair');
  }
  assert.equal(mode & 0o077, 0, 'A keypair file is readable by other users');
  return key;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const sol = (lamports: number) => `${(lamports / 1e9).toFixed(9)} SOL`;

/** Read the local build. Its hash must be the approved one and its IDL the one that the clients use. */
function readBuild({ binary, sha256: approved }: Approval) {
  const bytes = approvedBinary(binary, approved);
  const [built, client] = ['target/idl/gacha.json', 'client/idl/gacha.json'].map((path) =>
    readFileSync(path),
  );
  assert.ok(built.equals(client), 'The client IDL is not from the local build');
  return bytes;
}

function approvedBinary(path: string, approved: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), approved, 'The local ELF is not the approved build');
  return bytes;
}

const programDataAddress = (program: PublicKey) =>
  PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];

const optionalKey = (data: Buffer, at: number) =>
  data[at] === 1 ? new PublicKey(data.subarray(at + 1, at + 33)) : null;

export async function readProgram(connection: Connection, program: PublicKey, minContextSlot?: number) {
  const address = programDataAddress(program);
  const [account, data] = await connection.getMultipleAccountsInfo([program, address], {
    commitment: 'finalized',
    minContextSlot,
  });
  if (!account && !data) return null;
  assert.ok(
    account?.executable && account.owner.equals(LOADER),
    'The program account is in an unexpected state',
  );
  assert.ok(data, 'The program has been closed');
  assert.ok(data.owner.equals(LOADER), 'The program data account has another owner');
  assert.equal(data.data.readUInt32LE(0), 3, 'The program data account is in an unexpected state');
  return {
    address,
    slot: data.data.readBigUInt64LE(4),
    authority: optionalKey(data.data, 12),
    binary: data.data.subarray(PROGRAM_DATA_HEADER),
    lamports: data.lamports,
  };
}

export async function readBuffer(
  connection: Connection,
  buffer: PublicKey,
  approvedAuthority?: PublicKey,
  minContextSlot?: number,
) {
  const account = await connection.getAccountInfo(buffer, { commitment: 'finalized', minContextSlot });
  if (!account) return null;
  assert.ok(account.owner.equals(LOADER) && account.data.readUInt32LE(0) === 1, 'The buffer is not a buffer');
  const authority = optionalKey(account.data, 4);
  assert.ok(
    !approvedAuthority || authority?.equals(approvedAuthority),
    'The buffer belongs to another authority',
  );
  return {
    authority,
    lamports: account.lamports,
    binary: account.data.subarray(BUFFER_HEADER),
  };
}

/** Refuse a deployment above a limit, before anything is sent. */
export function checkDeployBudget(
  { fees, cost, available }: Record<'fees' | 'cost' | 'available', number>,
  limit = MAX_PROGRAM_COST,
) {
  assert.ok(fees <= MAX_DEPLOY_FEES, `The fees would exceed ${sol(MAX_DEPLOY_FEES)}. Nothing was sent`);
  assert.ok(cost <= limit, `The cost would exceed ${sol(limit)}. Nothing was sent`);
  assert.ok(available > cost, 'The payer cannot cover the cost. Nothing was sent');
}

export function deployFees(binary: Buffer, written: Buffer | null, landedWrites: number) {
  let missing = 0;
  for (let at = 0; at < binary.length; at += WRITE_BYTES) {
    const chunk = binary.subarray(at, at + WRITE_BYTES);
    if (!written?.subarray(at, at + chunk.length).equals(chunk)) missing++;
  }
  return (missing + landedWrites) * WRITE_FEE + OTHER_FEES;
}

function upgradeCosts(spent: number, before: number, size: number, rent: (length: number) => number) {
  const buffer = rent(size + BUFFER_HEADER);
  const dataDelta = rent(size + PROGRAM_DATA_HEADER) - rent(before + PROGRAM_DATA_HEADER);
  const fees = Math.ceil(size / WRITE_BYTES) * WRITE_FEE + OTHER_FEES;
  return {
    buffer,
    fees,
    spill: buffer - dataDelta,
    peak: spent + buffer + fees,
    after: spent + dataDelta + fees,
  };
}

export function upgradePeakCosts(
  spent: number,
  before: number,
  normal: number,
  recovery: number,
  rent: (length: number) => number,
) {
  const upgrade = upgradeCosts(spent, before, normal, rent);
  return {
    upgrade: { ...upgrade, peak: upgrade.peak + UPGRADE_OPERATIONS },
    recovery: upgradeCosts(upgrade.after + RECOVERY_TRIAL_RESERVE, normal, recovery, rent),
  };
}

async function eventually<T>(read: () => Promise<T | null | undefined | false>, seconds = 90) {
  for (let i = 0; i < seconds; i++) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(1000);
  }
  return null;
}

/** Print who can upgrade the program now and what the buffer still holds. */
export async function report(connection: Connection, program: PublicKey, buffer: PublicKey) {
  const [deployed, pending] = await Promise.all([
    readProgram(connection, program),
    readBuffer(connection, buffer),
  ]);
  console.log('Program', program.toBase58(), deployed ? `at slot ${deployed.slot}` : 'is not deployed');
  if (deployed) console.log('Upgrade authority', deployed.authority?.toBase58() ?? 'none');
  console.log('Buffer', buffer.toBase58(), pending ? `holds ${sol(pending.lamports)}` : 'does not exist');
}

/**
 * Run one official CLI command that reads the payer once from stdin. The child gets no other secret: its
 * environment is reduced and the user's Solana configuration is not read.
 */
async function solana(
  target: Target | UpgradeBufferTarget,
  payer: Keypair | null,
  args: string[],
  stop?: AbortSignal,
) {
  const labels: [path: string, label: string][] = [
    'programKey' in target ? [target.programKey, '<program key>'] : [target.authorityKey, '<authority key>'],
    [target.bufferKey, '<buffer key>'],
    [target.rpc, '<RPC>'],
  ];
  const redact = (text: string) =>
    labels.reduce((result, [path, label]) => result.replaceAll(path, label), text);
  if (payer) console.log('$ solana', redact(args.join(' ')));
  const child = Bun.spawn(['solana', '--config', '/dev/null', '--url', target.rpc, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: CLI_TIMEOUT_MS,
    signal: stop,
    killSignal: 'SIGINT',
  });
  if (payer) child.stdin.write(JSON.stringify([...payer.secretKey]));
  await child.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { ok: code === 0, stdout: redact(stdout).trim(), output: redact(`${stdout}${stderr}`).trim() };
}

const checkpoint = (stop?: AbortSignal) => assert.ok(!stop?.aborted, 'Interrupted');

/** Turn a signal into a stop at the next safe point, so that the state on chain is still reported. */
async function interruptible<T>(work: (stop: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const stop = () => {
    // Abort first: after a hangup the output can fail.
    controller.abort();
    console.log('Stopping. The state on chain follows within two minutes');
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    return await work(controller.signal);
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

/** Wait until no transaction of an earlier attempt can land, and return a finalized slot after that. */
async function waitForEarlierTransactions(connection: Connection, stop?: AbortSignal) {
  const last = (await connection.getBlockHeight('confirmed')) + BLOCKHASH_BLOCKS;
  console.log('Waiting until no transaction of an earlier attempt can land. This takes about a minute');
  const expired = await eventually(async () => {
    checkpoint(stop);
    return (await connection.getBlockHeight('finalized')) > last;
  }, 300);
  assert.ok(expired, 'The cluster is too slow. Nothing was sent');
  return connection.getSlot('finalized');
}

/**
 * An earlier attempt may have sent the final transaction just before it was killed. If that landed after the
 * CLI starts, the CLI would write the whole program again as an upgrade. Wait until it can no longer land.
 */
async function waitForEarlierAttempt(connection: Connection, program: PublicKey, stop?: AbortSignal) {
  const deployed = await readProgram(connection, program, await waitForEarlierTransactions(connection, stop));
  if (deployed) console.log('The earlier attempt deployed the program');
  return deployed !== null;
}

async function checkTarget(target: Target | UpgradeBufferTarget, payer: Keypair) {
  const { ok, output } = await solana(target, null, ['--version']);
  assert.ok(ok && output.split(' ')[1] === CLI_VERSION, `Use the Solana CLI ${CLI_VERSION}`);
  assert.ok(payer.publicKey.equals(target.admin), 'The payer is not the approved admin');
  const connection = new Connection(target.rpc, 'confirmed');
  assert.equal(await connection.getGenesisHash(), target.genesisHash, 'The RPC serves another cluster');
  return connection;
}

async function upgradeTarget(target: UpgradeBufferTarget) {
  const buffer = readKey(target.bufferKey).publicKey;
  console.log('Buffer address', buffer.toBase58());
  const connection = await checkTarget(target, readKey(target.authorityKey));
  const deployed = await readProgram(connection, target.program);
  assert.ok(
    deployed && deployed.authority?.equals(target.admin),
    'This program must already be owned by the approved upgrade authority',
  );
  assert.ok(!buffer.equals(target.program) && !buffer.equals(deployed.address), 'Use a separate buffer');
  const pending = await readBuffer(connection, buffer, target.admin);
  const cli = ['--keypair', target.authorityKey, '--commitment', 'finalized'];
  return { connection, buffer, deployed, pending, cli };
}

/** Refuse a wrong request before a key or the network is used. */
function checkUpgradeRequest({ sha256: approved, recovery, spent }: UpgradeTarget) {
  assert.ok(
    approved !== RETIRED_SHA256 && recovery?.sha256 !== RETIRED_SHA256,
    'The build before LUS-162 must not be installed again. Use the recovery build',
  );
  checkSpend(spent);
}

function checkSpend(spent: number) {
  assert.ok(
    Number.isSafeInteger(spent) && spent >= MIN_UPGRADE_SPEND,
    `Pass the cumulative spend before this upgrade, at least ${MIN_UPGRADE_SPEND} lamports`,
  );
}

/**
 * The cumulative Devnet spend: a recorded spend and what has left the admin wallet since that record. The
 * balance of the buffer is not part of it, because the budget of an upgrade already contains the whole buffer.
 * More than the recorded balance means that the record is wrong or that SOL came from outside.
 */
export function cumulativeSpend(
  recorded: { spent: number; balance: number },
  adminBalance: number,
  bufferBalance: number,
) {
  checkSpend(recorded.spent);
  const held = adminBalance + bufferBalance;
  assert.ok(
    held <= recorded.balance,
    `The admin wallet and the selected buffer hold ${held} lamports, ${held - recorded.balance} more than the recorded balance ${recorded.balance}. Check the recorded spend and balance`,
  );
  return recorded.spent + recorded.balance - held;
}

async function readOnly(target: GachaDeployment) {
  const connection = new Connection(target.rpc, 'finalized');
  assert.equal(await connection.getGenesisHash(), target.genesisHash, 'The RPC serves another cluster');
  return connection;
}

async function readCumulativeSpend(
  target: GachaDeployment,
  recorded: { spent: number; balance: number },
  bufferKey?: string,
) {
  const connection = await readOnly(target);
  const addresses = [target.admin, ...(bufferKey ? [readKey(bufferKey).publicKey] : [])];
  const [admin, buffer] = await connection.getMultipleAccountsInfo(addresses, 'finalized');
  assert.ok(admin, 'The admin wallet does not exist');
  return cumulativeSpend(recorded, admin.lamports, buffer?.lamports ?? 0);
}

async function readUpgradeCosts(
  connection: Connection,
  spent: number,
  before: number,
  size: number,
  recovery?: number,
) {
  const lengths = new Set([before + PROGRAM_DATA_HEADER, size + PROGRAM_DATA_HEADER, size + BUFFER_HEADER]);
  if (recovery !== undefined) {
    lengths.add(recovery + BUFFER_HEADER);
    lengths.add(recovery + PROGRAM_DATA_HEADER);
  }
  const bySize = new Map(
    await Promise.all(
      [...lengths].map(async (n) => [n, await connection.getMinimumBalanceForRentExemption(n)] as const),
    ),
  );
  const rent = (n: number) => bySize.get(n)!;
  const costs =
    recovery === undefined
      ? { upgrade: upgradeCosts(spent, before, size, rent) }
      : upgradePeakCosts(spent, before, size, recovery, rent);
  return { costs, peak: Math.max(...Object.values(costs).map((row) => row.peak)) };
}

/** Calculate the update and an immediate recovery from the local builds. It needs no key and sends nothing. */
async function printUpgradeCosts(target: GachaDeployment, spent: number) {
  checkSpend(spent);
  const connection = await readOnly(target);
  const deployed = await readProgram(connection, target.program);
  assert.ok(deployed, 'The program is not deployed');
  const { costs, peak } = await readUpgradeCosts(
    connection,
    spent,
    deployed.binary.length,
    statSync(releaseBinaries.normal).size,
    statSync(releaseBinaries.recovery).size,
  );
  console.log(JSON.stringify({ spent, ...costs, peak, left: MAX_UPGRADE_TOTAL - peak }, null, 2));
  assert.ok(peak <= MAX_UPGRADE_TOTAL, `The cumulative peak would exceed ${sol(MAX_UPGRADE_TOTAL)}`);
}

async function checkUpgradeBudget(
  target: UpgradeTarget,
  connection: Connection,
  before: number,
  size: number,
  bufferBalance: number,
) {
  const recovery = target.recovery && approvedBinary(target.recovery.binary, target.recovery.sha256).length;
  const { costs, peak } = await readUpgradeCosts(connection, target.spent, before, size, recovery);
  assert.ok(
    target.totalLimit === undefined || new URL(target.rpc).hostname === '127.0.0.1',
    'Only the local validator uses a separate budget',
  );
  const limit = target.totalLimit ?? MAX_UPGRADE_TOTAL;
  console.log('Upgrade cost estimates (lamports)', JSON.stringify(costs));
  assert.ok(peak <= limit, `The cumulative peak would exceed ${sol(limit)}. Nothing was sent`);
  const available = await connection.getBalance(target.admin, 'finalized');
  assert.ok(
    available >= Math.max(0, costs.upgrade.buffer - bufferBalance) + costs.upgrade.fees,
    'The upgrade authority cannot fund the buffer and fees. Nothing was sent',
  );
}

export async function writeUpgradeBuffer(target: UpgradeTarget) {
  checkUpgradeRequest(target);
  const { connection, buffer, deployed, pending, cli } = await upgradeTarget(target);
  const binary = approvedBinary(target.binary, target.sha256);
  const verified = ({ lamports }: { lamports: number }) =>
    console.log('Verified buffer', buffer.toBase58(), 'lamports', lamports, 'SHA-256', target.sha256);
  if (pending?.binary.equals(binary)) return verified(pending);
  assert.equal(
    sha256(deployed.binary),
    target.previousSha256,
    'The deployed program is not the expected prior build',
  );
  assert.ok(
    !pending || pending.binary.length === binary.length,
    'The buffer was allocated for another build',
  );
  await checkUpgradeBudget(target, connection, deployed.binary.length, binary.length, pending?.lamports ?? 0);
  const result = await interruptible((stop) =>
    solana(
      target,
      null,
      [
        ...cli,
        'program',
        'write-buffer',
        target.binary,
        '--buffer',
        target.bufferKey,
        '--buffer-authority',
        target.authorityKey,
        '--use-rpc',
        '--with-compute-unit-price',
        PRIORITY_FEE,
        '--max-sign-attempts',
        SIGN_ATTEMPTS,
        '--output',
        'json',
      ],
      stop,
    ),
  );
  const written = await readBuffer(connection, buffer);
  assert.ok(
    written && written.authority?.equals(target.admin) && written.binary.equals(binary),
    `Buffer ${buffer} is incomplete. Run the same command to resume, or recover the buffer. ${result.output}`,
  );
  verified(written);
}

export async function applyUpgrade(target: UpgradeTarget) {
  checkUpgradeRequest(target);
  const { connection, buffer, deployed, pending, cli } = await upgradeTarget(target);
  const binary = approvedBinary(target.binary, target.sha256);
  if (deployed.binary.equals(binary) && !pending) return;
  assert.equal(
    sha256(deployed.binary),
    target.previousSha256,
    'The deployed program is not the expected prior build',
  );
  assert.ok(pending && pending.binary.equals(binary), 'The buffer does not hold the approved build');
  await checkUpgradeBudget(target, connection, deployed.binary.length, binary.length, pending.lamports);
  const result = await interruptible((stop) =>
    solana(
      target,
      null,
      [
        ...cli,
        'program',
        'upgrade',
        buffer.toBase58(),
        target.program.toBase58(),
        '--upgrade-authority',
        target.authorityKey,
        '--output',
        'json',
      ],
      stop,
    ),
  );
  const after = await eventually(
    async () => {
      const current = await readProgram(connection, target.program);
      return current?.authority?.equals(target.admin) && current.binary.equals(binary) && current;
    },
    result.ok ? 90 : 45,
  );
  assert.ok(
    after && !(await readBuffer(connection, buffer)),
    `Upgrade is unverified. Inspect or recover buffer ${buffer}. ${result.output}`,
  );
  const spill = deployed.lamports + pending.lamports - after.lamports;
  console.log(
    'Verified upgrade',
    JSON.stringify({
      program: target.program.toBase58(),
      slot: String(after.slot),
      before: deployed.lamports,
      after: after.lamports,
      buffer: pending.lamports,
      spill,
      recipient: target.admin.toBase58(),
    }),
  );
  if (!result.ok) return;
  const { signature } = JSON.parse(result.stdout) as { signature: string };
  return signature;
}

/** The buffer may still be on its way from an interrupted attempt. Fail when it cannot appear any more. */
async function lateBuffer(connection: Connection, buffer: PublicKey, authority: PublicKey) {
  const slot = await interruptible((stop) => waitForEarlierTransactions(connection, stop));
  const late = await readBuffer(connection, buffer, authority, slot);
  if (late) return late;
  throw new Error(
    `Buffer ${buffer} does not exist. ${await latestTransaction(connection, buffer)}. Nothing was recovered`,
  );
}

async function latestTransaction(connection: Connection, buffer: PublicKey) {
  const [last] = await connection.getSignaturesForAddress(buffer, { limit: 1 }, 'finalized');
  if (!last) return 'It has no transaction';
  return `Its latest transaction is ${last.signature}${last.err ? ', which failed' : ''}`;
}

export async function recoverUpgradeBuffer(target: UpgradeBufferTarget) {
  const { connection, buffer, pending: found, cli } = await upgradeTarget(target);
  const pending = found ?? (await lateBuffer(connection, buffer, target.admin));
  const result = await interruptible((stop) =>
    solana(
      target,
      null,
      [
        ...cli,
        'program',
        'close',
        buffer.toBase58(),
        '--authority',
        target.authorityKey,
        '--recipient',
        target.admin.toBase58(),
        '--output',
        'json',
      ],
      stop,
    ),
  );
  assert.ok(
    await eventually(async () => !(await readBuffer(connection, buffer)), 45),
    `Buffer ${buffer} still holds ${pending.lamports} lamports. ${result.output}`,
  );
  if (!result.ok) {
    // Another command can have closed or used it, so the lamports may not be in the wallet.
    const current = await readProgram(connection, target.program);
    const program = current
      ? `The program now has SHA-256 ${sha256(current.binary)}, installed in slot ${current.slot}`
      : 'The program does not exist';
    throw new Error(
      `Buffer ${buffer} is gone, but the close command failed. ${await latestTransaction(connection, buffer)}. ${program}. ${result.output}`,
    );
  }
  console.log(
    'Recovered buffer',
    buffer.toBase58(),
    'lamports',
    pending.lamports,
    'recipient',
    target.admin.toBase58(),
  );
}

/** Create or resume the buffer, write the program and deploy it, with the program key as upgrade authority. */
export async function upload(target: Target, payer: Keypair, stop?: AbortSignal) {
  const connection = await checkTarget(target, payer);
  const program = readKey(target.programKey).publicKey;
  const buffer = readKey(target.bufferKey).publicKey;
  const binary = readBuild(target);
  assert.equal(await readProgram(connection, program), null, 'The program already exists');

  const pending = await readBuffer(connection, buffer);
  if (pending) {
    assert.ok(pending.authority?.equals(program), 'The buffer belongs to another authority');
    assert.equal(pending.binary.length, binary.length, 'The buffer was created for another build');
  }
  const [landed, dataRent, programRent, balance] = await Promise.all([
    connection.getSignaturesForAddress(buffer, { limit: 1000 }, 'confirmed'),
    connection.getMinimumBalanceForRentExemption(PROGRAM_DATA_HEADER + binary.length),
    connection.getMinimumBalanceForRentExemption(PROGRAM_SIZE),
    connection.getBalance(target.admin, 'confirmed'),
  ]);
  const fees = deployFees(binary, pending?.binary ?? null, landed.length);
  const cost = dataRent + programRent + fees;
  console.log('Binary', binary.length, 'bytes', sha256(binary));
  console.log('Payer', target.admin.toBase58(), 'holds', sol(balance));
  console.log('Expected cost', sol(cost), 'including fees of', sol(fees));
  checkDeployBudget({ fees, cost, available: balance + (pending?.lamports ?? 0) }, target.costLimit);
  if ((pending || landed.length) && (await waitForEarlierAttempt(connection, program, stop))) return;
  checkpoint(stop);

  const signers = ['--fee-payer', '-', '--upgrade-authority', target.programKey];
  const accounts = ['--program-id', target.programKey, '--buffer', target.bufferKey];
  const sending = ['--with-compute-unit-price', PRIORITY_FEE, '--max-sign-attempts', SIGN_ATTEMPTS];
  const deployment = ['program', 'deploy', target.binary, ...signers, ...accounts, ...sending];
  const result = await solana(target, payer, ['--keypair', target.programKey, ...deployment], stop);
  console.log(result.output);
  // The chain decides whether the deployment landed. The CLI can also fail after sending it.
  const deployed = await eventually(() => readProgram(connection, program), result.ok ? 90 : 45);
  assert.ok(deployed, 'The program is not deployed. Run the same command to resume, or close the buffer');
}

/** Read a signed handover back from its bytes. It must do nothing but give the authority to the admin. */
export function checkHandover(raw: Uint8Array, program: PublicKey, admin: PublicKey) {
  const transaction = Transaction.from(raw);
  assert.equal(transaction.instructions.length, 1, 'The handover must have one instruction');
  const [{ programId, data, keys }] = transaction.instructions;
  assert.ok(programId.equals(LOADER), 'The handover calls another program');
  assert.ok(data.equals(SET_AUTHORITY_CHECKED), 'The handover is not SetAuthorityChecked');
  assert.deepEqual(
    keys.map(({ pubkey }) => pubkey.toBase58()),
    [programDataAddress(program), program, admin].map((key) => key.toBase58()),
    'The handover names another program data account, current authority or new authority',
  );
  assert.ok(keys[1].isSigner && keys[2].isSigner, 'Both authorities must sign the handover');
  assert.ok(transaction.feePayer?.equals(admin), 'The handover has another fee payer');
  assert.ok(transaction.verifySignatures(), 'The handover has an invalid signature');
}

export function handoverInstruction(program: PublicKey, admin: PublicKey) {
  return new TransactionInstruction({
    programId: LOADER,
    data: SET_AUTHORITY_CHECKED,
    keys: [
      { pubkey: programDataAddress(program), isSigner: false, isWritable: true },
      { pubkey: program, isSigner: true, isWritable: false },
      { pubkey: admin, isSigner: true, isWritable: false },
    ],
  });
}

async function handOver(connection: Connection, target: Target, payer: Keypair) {
  const program = readKey(target.programKey);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  const transaction = new Transaction({ feePayer: target.admin, blockhash, lastValidBlockHeight });
  transaction.add(handoverInstruction(program.publicKey, target.admin));
  transaction.sign(payer, program);
  const raw = transaction.serialize();
  checkHandover(raw, program.publicKey, target.admin);
  const signature = await connection.sendRawTransaction(raw, { preflightCommitment: 'confirmed' });
  console.log('Handover', signature);
  const moved = await eventually(async () => {
    const deployed = await readProgram(connection, program.publicKey);
    return deployed?.authority?.equals(target.admin);
  });
  assert.ok(moved, 'The handover is not finalized. Run the same command to repeat only the handover');
}

/** Compare the finalized authority and program bytes with the approved values. */
export async function verify(target: Approval, program: PublicKey) {
  readBuild(target);
  const connection = new Connection(target.rpc, 'finalized');
  assert.equal(await connection.getGenesisHash(), target.genesisHash, 'The RPC serves another cluster');
  const deployed = await readProgram(connection, program);
  assert.ok(deployed, 'The program is not deployed');
  assert.equal(
    deployed.authority?.toBase58(),
    target.admin.toBase58(),
    'The admin is not the upgrade authority',
  );
  assert.equal(sha256(deployed.binary), target.sha256, 'The deployed program is not the approved build');
  console.log('Verified at finalized. Program', program.toBase58(), 'slot', deployed.slot.toString());
  console.log('Upgrade authority', target.admin.toBase58());
  console.log('SHA-256', sha256(deployed.binary));
}

/** Select the release by name and verify its approved bytes on the specified cluster. */
export async function verifyGachaBuild(target: GachaDeployment, args: readonly string[]) {
  const [approvedSha256 = '', kind = 'normal', ...extra] = args;
  assert.ok(
    (kind === 'normal' || kind === 'recovery') && !extra.length,
    'Use verify <approved SHA-256> [normal|recovery]',
  );
  await verify(releaseApproval(target, approvedSha256, kind), target.program);
}

/** Deploy, hand the authority over and verify. A rerun continues from the state on chain. */
export async function deploy(target: Target, payer: Keypair) {
  readBuild(target);
  const connection = await checkTarget(target, payer);
  const program = readKey(target.programKey).publicKey;
  const buffer = readKey(target.bufferKey).publicKey;
  try {
    await interruptible(async (stop) => {
      // The CLI would treat a deployment that is not finalized yet as a program to upgrade.
      const landed = await connection.getAccountInfo(program, 'confirmed');
      let deployed = landed && (await eventually(() => readProgram(connection, program)));
      assert.ok(deployed || !landed, 'The program is not finalized yet. Run the same command again');
      if (!deployed) {
        await upload(target, payer, stop);
        deployed = await readProgram(connection, program);
      }
      checkpoint(stop);
      // Repeating the CLI command on an existing program would write the whole program again as an upgrade.
      if (deployed?.authority?.equals(program)) await handOver(connection, target, payer);
      const left = await readBuffer(connection, buffer);
      assert.ok(
        !left,
        `The buffer ${buffer.toBase58()} is left over with ${sol(left?.lamports ?? 0)}. Use close-buffer`,
      );
      await verify(target, program);
    });
  } catch (error) {
    await report(connection, program, buffer).catch(() => console.log('The current state is unreadable'));
    throw error;
  }
}

/** Return the lamports of an unfinished deployment to the admin. It refuses anything but this buffer. */
export async function closeBuffer(target: Target, payer: Keypair) {
  const connection = await checkTarget(target, payer);
  const program = readKey(target.programKey).publicKey;
  const buffer = readKey(target.bufferKey).publicKey;
  const pending = await readBuffer(connection, buffer);
  assert.ok(pending, 'The buffer does not exist');
  assert.ok(pending.authority?.equals(program), 'The buffer belongs to another authority');
  const balance = await connection.getBalance(target.admin, 'confirmed');
  console.log('Payer', target.admin.toBase58(), 'holds', sol(balance));
  assert.ok(balance >= 10_000, 'The payer cannot cover the fee. Nothing was sent');
  // Without a recipient the CLI would read the payer from stdin a second time and fail.
  const accounts = ['--authority', target.programKey, '--recipient', target.admin.toBase58()];
  const closing = ['--keypair', '-', 'program', 'close', buffer.toBase58(), ...accounts];
  const closed = await interruptible(async (stop) => {
    const result = await solana(target, payer, closing, stop);
    console.log(result.output);
    return eventually(async () => !(await readBuffer(connection, buffer)));
  });
  if (!closed) await report(connection, program, buffer);
  assert.ok(closed, 'The buffer is still open');
  console.log('Closed', buffer.toBase58(), 'and returned', sol(pending.lamports));
}

if (import.meta.main) {
  const [command, ...args] = Bun.argv.slice(2);
  const [approvedSha256, ...rest] = args;
  if (command === 'recover-upgrade-buffer') {
    assert.ok(
      args.length === 0,
      'Use recover-upgrade-buffer with the approved authority and buffer keypair files',
    );
    const { DEMO_PAYER: authorityKey, GACHA_BUFFER: bufferKey } = process.env;
    assert.ok(authorityKey && bufferKey, 'Set DEMO_PAYER and GACHA_BUFFER to the approved keypair files');
    await recoverUpgradeBuffer({ ...devnetGacha(), authorityKey, bufferKey });
  } else if (command === 'upgrade-spend') {
    assert.ok(
      args.length === 2 && args.every((value) => /^\d+$/.test(value)),
      'Use upgrade-spend <recorded spend> <admin balance at that record>, both in lamports',
    );
    const [spent, balance] = args.map(Number);
    console.log(await readCumulativeSpend(devnetGacha(), { spent, balance }, process.env.GACHA_BUFFER));
  } else if (command === 'upgrade-costs') {
    assert.ok(args.length === 1 && /^\d+$/.test(args[0]), 'Use upgrade-costs <cumulative lamports>');
    await printUpgradeCosts(devnetGacha(), Number(args[0]));
  } else if (command === 'write-upgrade-buffer' || command === 'upgrade') {
    const [previousSha256, spent, kind, recoverySha256, ...extra] = rest;
    assert.ok(
      (kind === 'normal' || kind === 'recovery') &&
        /^[0-9a-f]{64}$/.test(previousSha256 ?? '') &&
        /^\d+$/.test(spent ?? '') &&
        !extra.length &&
        (kind === 'normal' ? /^[0-9a-f]{64}$/.test(recoverySha256 ?? '') : !recoverySha256),
      'Use <command> <new SHA-256> <previous SHA-256> <cumulative lamports> <normal|recovery> [recovery SHA-256 for normal]',
    );
    const { DEMO_PAYER: authorityKey, GACHA_BUFFER: bufferKey } = process.env;
    assert.ok(authorityKey && bufferKey, 'Set DEMO_PAYER and GACHA_BUFFER to the approved keypair files');
    const target: UpgradeTarget = {
      ...devnetApproval(approvedSha256, kind),
      previousSha256,
      authorityKey,
      bufferKey,
      spent: Number(spent),
      recovery: kind === 'normal' ? { binary: releaseBinaries.recovery, sha256: recoverySha256 } : undefined,
    };
    if (command === 'write-upgrade-buffer') await writeUpgradeBuffer(target);
    else
      console.log(
        'Upgrade signature',
        (await applyUpgrade(target)) ??
          'unknown. The program already has this build. Use verify for its slot',
      );
  } else if (command === 'verify') {
    await verifyGachaBuild(devnetGacha(), args);
  } else {
    assert.ok(rest.length === 0, 'Use <command> <approved SHA-256>');
    assert.ok(command === 'deploy' || command === 'close-buffer', 'Unknown command');
    const { GACHA_PROGRAM_KEY: programKey, GACHA_BUFFER: bufferKey } = process.env;
    assert.ok(programKey && bufferKey, 'Set GACHA_PROGRAM_KEY and GACHA_BUFFER for this run');
    const approval = devnetApproval(approvedSha256);
    const { program } = approval;
    assert.ok(readKey(programKey).publicKey.equals(program), 'The program key is not for the approved ID');
    const target = { ...approval, programKey, bufferKey };
    await (command === 'deploy' ? deploy : closeBuffer)(target, devnetPayer());
  }
}
