import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import clusters from '../client/clusters.json' with { type: 'json' };
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { devnetPayer } from './devnet-payer.ts';

export const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const CLI_VERSION = '4.4.2';
const DEVNET_ADMIN = new PublicKey('2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo');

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
/** The approved total, less the highest estimate for the pool and 100 coins, and the later trial purchases. */
export const MAX_PROGRAM_COST = 2_400_000_000 - 370_000_000 - 19_838_500;
const PRIORITY_FEE = '20000';
const SIGN_ATTEMPTS = '30';
const CLI_TIMEOUT_MS = 45 * 60_000;

export interface Target {
  rpc: string;
  genesisHash: string;
  /** Pays for the deployment and receives the upgrade authority. */
  admin: PublicKey;
  /** Keypair file of the program ID. It is also the upgrade authority until the handover. */
  programKey: string;
  /** Keypair file of the buffer. Keep it until the deployment is verified, because a resume needs it. */
  bufferKey: string;
  binary: string;
}

function readKey(path: string): Keypair {
  assert.equal(statSync(path).mode & 0o077, 0, 'A keypair file is readable by other users');
  try {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
  } catch {
    throw new Error('A keypair file is not a Solana keypair');
  }
}

const programDataAddress = (program: PublicKey) =>
  PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];

const optionalKey = (data: Buffer, at: number) =>
  data[at] === 1 ? new PublicKey(data.subarray(at + 1, at + 33)) : null;

export async function readProgram(connection: Connection, program: PublicKey) {
  const address = programDataAddress(program);
  const [account, data] = await connection.getMultipleAccountsInfo([program, address], 'finalized');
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
  };
}

export async function readBuffer(connection: Connection, buffer: PublicKey) {
  const account = await connection.getAccountInfo(buffer, 'finalized');
  if (!account) return null;
  assert.ok(account.owner.equals(LOADER) && account.data.readUInt32LE(0) === 1, 'The buffer is not a buffer');
  return {
    authority: optionalKey(account.data, 4),
    lamports: account.lamports,
    binary: account.data.subarray(BUFFER_HEADER),
  };
}

export function deployFees(binary: Buffer, written: Buffer | null, landedWrites: number) {
  let missing = 0;
  for (let at = 0; at < binary.length; at += WRITE_BYTES) {
    const chunk = binary.subarray(at, at + WRITE_BYTES);
    if (!written?.subarray(at, at + chunk.length).equals(chunk)) missing++;
  }
  return (missing + landedWrites) * WRITE_FEE + OTHER_FEES;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sol = (lamports: number) => `${(lamports / 1e9).toFixed(9)} SOL`;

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
async function solana(target: Target, payer: Keypair | null, args: string[]) {
  const labels: [path: string, label: string][] = [
    [target.programKey, '<program key>'],
    [target.bufferKey, '<buffer key>'],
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
  });
  const stop = () => child.kill('SIGINT');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (payer) child.stdin.write(JSON.stringify([...payer.secretKey]));
    await child.stdin.end();
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { ok: code === 0, output: redact(`${stdout}${stderr}`).trim() };
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function checkTarget(target: Target, payer: Keypair) {
  const { ok, output } = await solana(target, null, ['--version']);
  assert.ok(ok && output.split(' ')[1] === CLI_VERSION, `Use the Solana CLI ${CLI_VERSION}`);
  assert.ok(payer.publicKey.equals(target.admin), 'The payer is not the approved admin');
  const connection = new Connection(target.rpc, 'confirmed');
  assert.equal(await connection.getGenesisHash(), target.genesisHash, 'The RPC serves another cluster');
  return connection;
}

/** Create or resume the buffer, write the program and deploy it, with the program key as upgrade authority. */
export async function upload(target: Target, payer: Keypair) {
  const connection = await checkTarget(target, payer);
  const program = readKey(target.programKey).publicKey;
  const buffer = readKey(target.bufferKey).publicKey;
  const binary = readFileSync(target.binary);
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
  assert.ok(fees <= MAX_DEPLOY_FEES, `The fees would exceed ${sol(MAX_DEPLOY_FEES)}. Nothing was sent`);
  assert.ok(cost <= MAX_PROGRAM_COST, `The cost would exceed ${sol(MAX_PROGRAM_COST)}. Nothing was sent`);
  assert.ok(balance + (pending?.lamports ?? 0) > cost, 'The payer cannot cover the cost. Nothing was sent');

  const signers = ['--fee-payer', '-', '--upgrade-authority', target.programKey];
  const accounts = ['--program-id', target.programKey, '--buffer', target.bufferKey];
  const sending = ['--with-compute-unit-price', PRIORITY_FEE, '--max-sign-attempts', SIGN_ATTEMPTS];
  const deployment = ['program', 'deploy', target.binary, ...signers, ...accounts, ...sending];
  const result = await solana(target, payer, ['--keypair', target.programKey, ...deployment]);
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
export async function verify(target: Omit<Target, 'programKey' | 'bufferKey'>, program: PublicKey) {
  const connection = new Connection(target.rpc, 'finalized');
  assert.equal(await connection.getGenesisHash(), target.genesisHash, 'The RPC serves another cluster');
  const deployed = await readProgram(connection, program);
  assert.ok(deployed, 'The program is not deployed');
  assert.equal(
    deployed.authority?.toBase58(),
    target.admin.toBase58(),
    'The admin is not the upgrade authority',
  );
  assert.equal(sha256(deployed.binary), sha256(readFileSync(target.binary)), 'The deployed program differs');
  console.log('Verified at finalized. Program', program.toBase58(), 'slot', deployed.slot.toString());
  console.log('Upgrade authority', target.admin.toBase58());
  console.log('SHA-256', sha256(deployed.binary));
}

/** Deploy, hand the authority over and verify. A rerun continues from the state on chain. */
export async function deploy(target: Target, payer: Keypair) {
  const connection = await checkTarget(target, payer);
  const program = readKey(target.programKey).publicKey;
  const buffer = readKey(target.bufferKey).publicKey;
  try {
    // The CLI would treat a deployment that is not finalized yet as a program to upgrade.
    const landed = await connection.getAccountInfo(program, 'confirmed');
    let deployed = landed && (await eventually(() => readProgram(connection, program)));
    assert.ok(deployed || !landed, 'The program is not finalized yet. Run the same command again');
    if (!deployed) {
      await upload(target, payer);
      deployed = await readProgram(connection, program);
    }
    // Repeating the CLI command on an existing program would write the whole program again as an upgrade.
    if (deployed?.authority?.equals(program)) await handOver(connection, target, payer);
    await verify(target, program);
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
  // Without a recipient the CLI would read the payer from stdin a second time and fail.
  const accounts = ['--authority', target.programKey, '--recipient', target.admin.toBase58()];
  const closing = ['--keypair', '-', 'program', 'close', buffer.toBase58(), ...accounts];
  const result = await solana(target, payer, closing);
  console.log(result.output);
  const closed = await eventually(async () => !(await readBuffer(connection, buffer)));
  if (!closed) await report(connection, program, buffer);
  assert.ok(closed, 'The buffer is still open');
  console.log('Closed', buffer.toBase58(), 'and returned', sol(pending.lamports));
}

if (import.meta.main) {
  const [command, ...rest] = Bun.argv.slice(2);
  assert.ok(rest.length === 0, 'This command takes no other argument');
  const devnet = {
    rpc: clusters.devnet.rpc,
    genesisHash: clusters.devnet.genesisHash,
    admin: DEVNET_ADMIN,
    binary: 'target/deploy/gacha.so',
  };
  const program = new PublicKey(idl.address);
  if (command === 'verify') await verify(devnet, program);
  else {
    assert.ok(command === 'deploy' || command === 'close-buffer', 'Use deploy, close-buffer or verify');
    const { GACHA_PROGRAM_KEY: programKey, GACHA_BUFFER: bufferKey } = process.env;
    assert.ok(programKey && bufferKey, 'Set GACHA_PROGRAM_KEY and GACHA_BUFFER in .env');
    assert.ok(readKey(programKey).publicKey.equals(program), 'The program key does not match the IDL');
    const target = { ...devnet, programKey, bufferKey };
    await (command === 'deploy' ? deploy : closeBuffer)(target, devnetPayer());
  }
}
