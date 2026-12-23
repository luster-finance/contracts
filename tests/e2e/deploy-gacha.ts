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
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeBuffer,
  deploy,
  handoverInstruction,
  LOADER,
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
const connection = new Connection(rpc, 'confirmed');
const binary = 'target/deploy/gacha.so';

const targetFor = async (name: string, url = rpc): Promise<Target> => ({
  rpc: url,
  genesisHash: await connection.getGenesisHash(),
  admin: payer.publicKey,
  programKey: join(directory, `${name}-program.json`),
  bufferKey: join(directory, `${name}-buffer.json`),
  binary,
});

// The parent runs each operation in a child, as an operator would, so that it can interrupt it and read all output.
const [operation, name, url] = Bun.argv.slice(2);
if (operation) {
  const operations = { deploy, upload, 'close-buffer': closeBuffer };
  assert.ok(operation in operations);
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
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
    during?.(child),
  ]);
  const output = stdout + stderr;
  conceals(output, 'the output');
  assert.ok(!output.includes(directory!), 'A keypair path appears in the output');
  return { ok: code === 0, output };
}

function passed(step: string, details: object) {
  console.log(JSON.stringify({ case: `deploy: ${step}`, ...details }));
}

/** Stop the operation while the buffer is partly written, and read the CLI process on the way. */
async function interrupt(child: Bun.Subprocess, buffer: PublicKey) {
  const size = readFileSync(binary).length;
  for (;;) {
    assert.equal(child.exitCode, null, 'The deployment ended before it could be interrupted');
    const account = await connection.getAccountInfo(buffer, 'processed');
    const written = account ? account.data.subarray(37).filter((byte) => byte !== 0).length : 0;
    if (written > size / 20) break;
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

// 1. An interrupted deployment stops the CLI, keeps the buffer and can be resumed.
const main = createKeys('main');
const started = performance.now();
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
const writes = Math.ceil(readFileSync(binary).length / 864);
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
const space = 37 + 64;
const initialize = new TransactionInstruction({
  programId: LOADER,
  data: Buffer.from([0, 0, 0, 0]),
  keys: [
    { pubkey: spare.publicKey, isSigner: false, isWritable: true },
    { pubkey: main.program.publicKey, isSigner: false, isWritable: false },
  ],
});
const create = SystemProgram.createAccount({
  fromPubkey: payer.publicKey,
  newAccountPubkey: spare.publicKey,
  lamports: await connection.getMinimumBalanceForRentExemption(space),
  space,
  programId: LOADER,
});
await sendAndConfirmTransaction(connection, new Transaction().add(create, initialize), [payer, spare]);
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

// The operations write no file, so only the four throwaway keypairs of this check are left.
assert.equal(readdirSync(directory).length, 4);
console.log(`E2E PASS deploy-gacha: ${((performance.now() - started) / 1000).toFixed(0)} seconds`);
