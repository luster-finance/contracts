// Local validator check of scripts/deploy-gacha.ts with throwaway keys. scripts/test-deploy.sh starts it.
import {
  Connection,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeBuffer,
  deploy,
  handoverInstruction,
  LOADER,
  MAX_PROGRAM_COST,
  readBuffer,
  readProgram,
  type Target,
  upload,
  verify,
} from '../../scripts/deploy-gacha.ts';
import { devnetPayer } from '../../scripts/devnet-payer.ts';

const { DEPLOY_TEST_RPC: rpc, DEPLOY_TEST_DIR: directory } = process.env;
assert.ok(rpc && directory, 'Run scripts/test-deploy.sh');
assert.equal(new URL(rpc).hostname, '127.0.0.1');
const payer = devnetPayer();
const started = performance.now();
const connection = new Connection(rpc, 'confirmed');
const binary = 'target/deploy/gacha.so';
const build = readFileSync(binary);
const sha256 = createHash('sha256').update(build).digest('hex');

/** The validator charges 6,960 lamports of rent for a byte and Devnet 2,575. */
const costLimit = Math.ceil((MAX_PROGRAM_COST * 6_960) / 2_575);

const targetFor = async (name: string, url = rpc): Promise<Target> => ({
  rpc: url,
  genesisHash: await connection.getGenesisHash(),
  admin: payer.publicKey,
  programKey: join(directory, `${name}-program.json`),
  bufferKey: join(directory, `${name}-buffer.json`),
  binary,
  sha256,
  costLimit,
});

// The parent runs each operation in a child, as an operator would, so that it can interrupt it and read all output.
const [operation, name, url] = Bun.argv.slice(2);
if (operation) {
  const operations = { deploy, upload, 'close-buffer': closeBuffer };
  assert.ok(operation in operations);
  assert.equal(new URL(url).hostname, '127.0.0.1');
  await operations[operation as keyof typeof operations](await targetFor(name, url), payer);
  process.exit(0);
}

const secrets = [
  process.env.PRIVATE_KEY!,
  JSON.stringify([...payer.secretKey]).slice(1, -1),
  Buffer.from(payer.secretKey).toString('hex'),
];
const conceals = (text: string, place: string) =>
  assert.ok(!secrets.some((secret) => text.includes(secret)), `The payer key appears in ${place}`);

function createKeys(name: string) {
  const [program, buffer] = [Keypair.generate(), Keypair.generate()];
  for (const [kind, key] of Object.entries({ program, buffer })) {
    const path = join(directory!, `${name}-${kind}.json`);
    writeFileSync(path, JSON.stringify([...key.secretKey]), { mode: 0o600, flag: 'wx' });
  }
  return { program, buffer };
}

async function run(
  operation: string,
  name: string,
  url = rpc!,
  during?: (child: Bun.Subprocess) => Promise<void>,
) {
  const child = Bun.spawn(
    [process.execPath, '--env-file=/dev/null', import.meta.path, operation, name, url],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code, problem] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
    during?.(child).catch((error: Error) => error),
  ]);
  const output = stdout + stderr;
  conceals(output, 'the output');
  assert.ok(!output.includes(directory!), 'A keypair path appears in the output');
  assert.ok(!problem, `${problem?.message}\n${output}`);
  return { ok: code === 0, output };
}

function passed(step: string, details: object) {
  console.log(JSON.stringify({ case: `deploy: ${step}`, ...details }));
}

/** Stop the operation while the buffer is partly written, and read the CLI process on the way. */
async function interrupt(child: Bun.Subprocess, buffer: PublicKey) {
  for (;;) {
    assert.equal(child.exitCode, null, 'The deployment ended before it could be interrupted');
    const account = await connection.getAccountInfo(buffer, 'processed');
    const written = account ? account.data.subarray(37).filter((byte) => byte !== 0).length : 0;
    if (written > build.length / 20) break;
    await Bun.sleep(20);
  }
  const processes = Bun.spawnSync(['ps', 'axeww', '-o', 'command']).stdout.toString().split('\n');
  const cli = processes.filter((line) => line.includes('program deploy') && line.includes('--fee-payer -'));
  assert.ok(cli.length > 0, 'The Solana CLI is not running');
  conceals(cli.join('\n'), 'the arguments or environment of the Solana CLI');
  child.kill('SIGINT');
}

const signatures = async (address: PublicKey) =>
  (await connection.getSignaturesForAddress(address, { limit: 1000 })).filter(({ err }) => !err);

const cliRunning = () =>
  Bun.spawnSync(['ps', 'axww', '-o', 'command']).stdout.toString().includes(directory!.concat('/'));

/** Create a small buffer, which no deployment can use. */
async function createBuffer(key: Keypair, authority: PublicKey) {
  const space = 37 + 64;
  const create = SystemProgram.createAccount({
    fromPubkey: payer.publicKey,
    newAccountPubkey: key.publicKey,
    lamports: await connection.getMinimumBalanceForRentExemption(space),
    space,
    programId: LOADER,
  });
  const initialize = new TransactionInstruction({
    programId: LOADER,
    data: Buffer.from([0, 0, 0, 0]),
    keys: [
      { pubkey: key.publicKey, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: false, isWritable: false },
    ],
  });
  await sendAndConfirmTransaction(connection, new Transaction().add(create, initialize), [payer, key], {
    commitment: 'finalized',
  });
}

// 0. A wrong cluster, payer, build or buffer stops before the CLI sends anything.
const early = createKeys('early');
const planned = await targetFor('early');
const stranger = Keypair.generate();
await assert.rejects(deploy({ ...planned, genesisHash: LOADER.toBase58() }, payer), /another cluster/);
await assert.rejects(deploy(planned, stranger), /not the approved admin/);
await assert.rejects(deploy({ ...planned, sha256: '00'.repeat(32) }, payer), /not the approved build/);
await assert.rejects(
  deploy({ ...planned, costLimit: undefined }, payer),
  /cost would exceed 1\.978640400 SOL/,
);
await assert.rejects(closeBuffer(planned, payer), /does not exist/);
await createBuffer(early.buffer, stranger.publicKey);
await assert.rejects(deploy(planned, payer), /belongs to another authority/);
await assert.rejects(closeBuffer(planned, payer), /belongs to another authority/);
assert.equal((await signatures(early.program.publicKey)).length, 0);
assert.equal((await signatures(early.buffer.publicKey)).length, 1);
passed('refused before sending', { buffer: early.buffer.publicKey.toBase58() });

// 1. An interrupted deployment stops the CLI, keeps the buffer and can be resumed.
const main = createKeys('main');
const stopped = await run('deploy', 'main', rpc, (child) => interrupt(child, main.buffer.publicKey));
assert.ok(!stopped.ok);
assert.match(stopped.output, /is not deployed/);
assert.match(stopped.output, new RegExp(`Buffer ${main.buffer.publicKey.toBase58()} holds`));
assert.ok(!cliRunning(), 'The Solana CLI is still running after the interruption');
const partial = await signatures(main.buffer.publicKey);
assert.ok(await readBuffer(connection, main.buffer.publicKey));
passed('interrupted', { landed: partial.length, seconds: (performance.now() - started) / 1000 });

// 2. The resumed upload adds only what was missing and leaves the program key as authority.
const resumed = await run('upload', 'main');
assert.ok(resumed.ok, resumed.output);
const uploaded = await readProgram(connection, main.program.publicKey);
assert.ok(uploaded, 'The resumed upload did not deploy');
assert.ok(uploaded.authority?.equals(main.program.publicKey));
assert.equal(await readBuffer(connection, main.buffer.publicKey), null);
const all = await signatures(main.buffer.publicKey);
const writes = Math.ceil(build.length / 864);
passed('resumed', { transactions: all.length, expected: writes + 2 });
assert.ok(
  all.length >= writes + 2 && all.length <= writes + 2 + 30,
  'The write size or a resume is not as planned',
);

// 3. A handover that the RPC refuses leaves the authority readable, and a rerun repeats only the handover.
const refusing = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const body = await request.text();
    if (body.includes('"sendTransaction"'))
      return Response.json({
        jsonrpc: '2.0',
        id: JSON.parse(body).id,
        error: { code: -32005, message: 'refused' },
      });
    return fetch(rpc!, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  },
});
const failed = await run('deploy', 'main', `http://127.0.0.1:${refusing.port}`);
await refusing.stop(true);
assert.ok(!failed.ok);
assert.match(failed.output, new RegExp(`Upgrade authority ${main.program.publicKey.toBase58()}`));
assert.ok(!failed.output.includes('Verified at finalized'));
await assert.rejects(verify(await targetFor('main'), main.program.publicKey), /not the upgrade authority/);

const moved = await run('deploy', 'main');
assert.ok(moved.ok, moved.output);
assert.match(moved.output, /Verified at finalized/);
assert.ok(!moved.output.includes('$ solana'), 'The rerun repeated the upload');
const final = await readProgram(connection, main.program.publicKey);
assert.ok(final, 'The program disappeared');
assert.ok(final.authority?.equals(payer.publicKey));
assert.equal(final.slot, uploaded.slot);
passed('handed over after a refusal', { slot: final.slot.toString() });

// 4. The program key can no longer change the authority or upgrade the program.
const refused = async (instruction: TransactionInstruction) => {
  const transaction = new Transaction().add(instruction);
  const error = await sendAndConfirmTransaction(connection, transaction, [payer, main.program]).then(
    () => assert.fail('The program key still has the upgrade authority'),
    (error: { transactionLogs?: string[]; logs?: string[] }) => error,
  );
  assert.match(
    (error.transactionLogs ?? error.logs ?? []).join('\n'),
    /Incorrect upgrade authority provided/,
  );
};
await refused(handoverInstruction(main.program.publicKey, payer.publicKey));
const spare = Keypair.generate();
await createBuffer(spare, main.program.publicKey);
await refused(
  new TransactionInstruction({
    programId: LOADER,
    data: Buffer.from([3, 0, 0, 0]),
    keys: [
      { pubkey: final.address, isSigner: false, isWritable: true },
      { pubkey: main.program.publicKey, isSigner: false, isWritable: true },
      { pubkey: spare.publicKey, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: main.program.publicKey, isSigner: true, isWritable: false },
    ],
  }),
);
passed('the program key has no authority left', { program: main.program.publicKey.toBase58() });

// A buffer that is left over after the deployment fails the command, which names it instead of a success.
await createBuffer(main.buffer, main.program.publicKey);
const leftover = await run('deploy', 'main');
assert.ok(!leftover.ok);
assert.match(
  leftover.output,
  new RegExp(`${main.buffer.publicKey.toBase58()} is left over with 0\\.\\d+ SOL`),
);
assert.ok(!leftover.output.includes('Verified at finalized'));
const cleared = await run('close-buffer', 'main');
assert.ok(cleared.ok, cleared.output);
const verified = await run('deploy', 'main');
assert.ok(verified.ok, verified.output);
passed('left-over buffer reported', { buffer: main.buffer.publicKey.toBase58() });

// 5. An abandoned buffer returns its lamports to the admin.
const abandoned = createKeys('abandoned');
const cut = await run('deploy', 'abandoned', rpc, (child) => interrupt(child, abandoned.buffer.publicKey));
assert.ok(!cut.ok);
const held = await readBuffer(connection, abandoned.buffer.publicKey);
assert.ok(held);
const before = await connection.getBalance(payer.publicKey, 'finalized');
const closed = await run('close-buffer', 'abandoned');
assert.ok(closed.ok, closed.output);
assert.equal(await readBuffer(connection, abandoned.buffer.publicKey), null);
const returned = (await connection.getBalance(payer.publicKey, 'finalized')) - before;
assert.ok(
  returned > held.lamports - 20_000 && returned <= held.lamports,
  `Only ${returned} lamports returned`,
);
passed('closed', { held: held.lamports, returned });

// 6. One command deploys from nothing to the verified handover.
const whole = createKeys('whole');
const complete = await run('deploy', 'whole');
assert.ok(complete.ok, complete.output);
assert.match(complete.output, /Verified at finalized/);
const deployed = await readProgram(connection, whole.program.publicKey);
assert.ok(deployed?.authority?.equals(payer.publicKey));
assert.equal(await readBuffer(connection, whole.buffer.publicKey), null);
passed('from nothing', { transactions: (await signatures(whole.buffer.publicKey)).length });

// 7. A final transaction of an earlier attempt that lands late is not followed by a second upload.
const late = createKeys('late');
const lateTarget = await targetFor('late');
const writing = ['program', 'write-buffer', binary, '--fee-payer', '-', '--buffer', lateTarget.bufferKey];
const authority = ['--keypair', lateTarget.programKey, '--buffer-authority', lateTarget.programKey];
const writer = Bun.spawn(['solana', '--config', '/dev/null', '--url', rpc, ...writing, ...authority], {
  stdin: 'pipe',
  stdout: 'ignore',
  stderr: 'inherit',
});
writer.stdin.write(JSON.stringify([...payer.secretKey]));
await writer.stdin.end();
assert.equal(await writer.exited, 0);
// The script reads the buffer at finalized and the sent writes at confirmed. A rerun before the writes are final
// counts them twice and stops at the fee limit. The runbook waits two minutes after a killed attempt.
const writesSent = (await signatures(late.buffer.publicKey)).length;
assert.equal(await readBuffer(connection, late.buffer.publicKey), null, 'The buffer is already finalized');
const hasty = await run('deploy', 'late');
assert.ok(!hasty.ok);
assert.match(hasty.output, /fees would exceed 0\.010000000 SOL\. Nothing was sent/);
assert.ok(!hasty.output.includes('$ solana'), 'The hasty rerun started the Solana CLI');
assert.equal((await signatures(late.buffer.publicKey)).length, writesSent);
const written = async () => (await readBuffer(connection, late.buffer.publicKey))?.binary.equals(build);
for (let i = 0; i < 90 && !(await written()); i++) await Bun.sleep(1000);
assert.ok(await written(), 'The buffer is not finalized after 90 seconds');
passed('hasty rerun refused', { sent: writesSent });
const [programData] = PublicKey.findProgramAddressSync([late.program.publicKey.toBuffer()], LOADER);
const length = Buffer.alloc(8);
length.writeBigUInt64LE(BigInt(build.length));
const lateDeployment = new Transaction().add(
  SystemProgram.createAccount({
    fromPubkey: payer.publicKey,
    newAccountPubkey: late.program.publicKey,
    lamports: await connection.getMinimumBalanceForRentExemption(36),
    space: 36,
    programId: LOADER,
  }),
  new TransactionInstruction({
    programId: LOADER,
    data: Buffer.concat([Buffer.from([2, 0, 0, 0]), length]),
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: late.program.publicKey, isSigner: false, isWritable: true },
      { pubkey: late.buffer.publicKey, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: late.program.publicKey, isSigner: true, isWritable: false },
    ],
  }),
);
const recovered = await run('deploy', 'late', rpc, async () => {
  // Later than the first reads of the script and well inside its wait.
  await Bun.sleep(10_000);
  await sendAndConfirmTransaction(connection, lateDeployment, [payer, late.program]);
});
assert.ok(recovered.ok, recovered.output);
assert.match(recovered.output, /The earlier attempt deployed the program/);
assert.ok(!recovered.output.includes('$ solana'), 'The script started a second upload');
assert.match(recovered.output, /Verified at finalized/);
passed('late landing', { transactions: (await signatures(late.buffer.publicKey)).length });

// The operations write no file, so only the throwaway keypairs of the five cases are left.
assert.equal(readdirSync(directory).length, 10);
console.log(`E2E PASS deploy-gacha: ${((performance.now() - started) / 1000).toFixed(0)} seconds`);
