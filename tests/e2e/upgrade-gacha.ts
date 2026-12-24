import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Connection,
  Keypair,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  applyUpgrade,
  LOADER,
  readBuffer,
  readProgram,
  recoverUpgradeBuffer,
  upgradePeakCosts,
  verifyGachaBuild,
  writeUpgradeBuffer,
} from '../../scripts/deploy-gacha.ts';
import { gachaProgram } from '../../client/gacha.mjs';

const rpc = new URL(process.env.ANCHOR_PROVIDER_URL!);
assert.equal(rpc.protocol, 'http:');
assert.equal(rpc.hostname, '127.0.0.1');
const authorityKey = process.env.ANCHOR_WALLET!;
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(authorityKey, 'utf8'))));
const scratch = process.env.LUS162_UPGRADE_DIR!;
const stage = process.argv[2];
const normal = 'target/deploy/gacha.so';
const recovery = 'target/deploy/gacha-recovery.so';
const prior = process.env.LUS162_PREVIOUS_ELF!;
const priorSpend = 1_713_553_043;
const sha256 = (binary: Buffer) => createHash('sha256').update(binary).digest('hex');
const [oldBytes, normalBytes, recoveryBytes] = [prior, normal, recovery].map((path) => readFileSync(path));
assert.equal(oldBytes.length, 555_576);
const hashes = [oldBytes, normalBytes, recoveryBytes].map(sha256);
const connection = new Connection(rpc.href, 'finalized');
const recoveryStage = stage.endsWith('recovery');
const bufferKey = join(
  scratch,
  recoveryStage ? 'recovery.json' : stage === 'recover-partial' ? 'partial.json' : 'normal.json',
);
let buffer: Keypair;
if (['recover-partial', 'interrupt-normal', 'stage-recovery'].includes(stage) && !existsSync(bufferKey)) {
  buffer = Keypair.generate();
  writeFileSync(bufferKey, JSON.stringify(Array.from(buffer.secretKey)), { mode: 0o600, flag: 'wx' });
} else {
  buffer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(bufferKey, 'utf8'))));
}
const target = {
  rpc: rpc.href,
  genesisHash: await connection.getGenesisHash(),
  admin: admin.publicKey,
  program: gachaProgram,
  authorityKey,
  bufferKey,
  binary: recoveryStage ? recovery : normal,
  sha256: hashes[recoveryStage ? 2 : 1],
  previousSha256: hashes[recoveryStage ? 1 : 0],
  spent: priorSpend,
  totalLimit: 50_000_000_000,
  recovery: recoveryStage ? undefined : { binary: recovery, sha256: hashes[2] },
};
const payerBalance = () => connection.getBalance(admin.publicKey, 'finalized');
const deployedBefore = await readProgram(connection, gachaProgram);
assert(deployedBefore && deployedBefore.authority?.equals(admin.publicKey));
assert.equal(sha256(deployedBefore.binary), target.previousSha256);
const started = performance.now();
const rent = (size: number) => connection.getMinimumBalanceForRentExemption(size, 'finalized');
// The rehearsal can still have confirmed payments that are not finalized. They are not a cost of this stage.
async function settledBalance() {
  for (let i = 0; i < 90; i++) {
    const [finalized, confirmed] = await Promise.all([
      payerBalance(),
      connection.getBalance(admin.publicKey, 'confirmed'),
    ]);
    if (finalized === confirmed) return finalized;
    await Bun.sleep(500);
  }
  throw new Error('The earlier payments were not finalized');
}
const before = await settledBalance();
// The CLI writes a buffer in pieces of 960 bytes when one key signs.
const chunks = (binary: Buffer) =>
  Array.from({ length: Math.ceil(binary.length / 960) }, (_, i) => binary.subarray(i * 960, (i + 1) * 960));
const transactions = async () => {
  const history = await connection.getSignaturesForAddress(buffer.publicKey, {}, 'finalized');
  assert(history.length < 1_000);
  return history;
};
const report = (fields: Record<string, unknown>) =>
  console.log(
    JSON.stringify({
      stage,
      milliseconds: Math.round(performance.now() - started),
      ...fields,
    }),
  );

if (stage === 'recover-partial') {
  const space = normalBytes.length + 37;
  const lamports = await rent(space);
  const initialize = new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
      { pubkey: admin.publicKey, isSigner: false, isWritable: false },
    ],
    data: Buffer.alloc(4),
  });
  const firstChunk = normalBytes.subarray(0, 512);
  const write = Buffer.alloc(16 + firstChunk.length);
  write.writeUInt32LE(1);
  write.writeBigUInt64LE(BigInt(firstChunk.length), 8);
  firstChunk.copy(write, 16);
  const writeFirstChunk = new TransactionInstruction({
    programId: LOADER,
    keys: initialize.keys.map((key, i) => ({ ...key, isSigner: i === 1 })),
    data: write,
  });
  const createSignature = await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: buffer.publicKey,
        lamports,
        space,
        programId: LOADER,
      }),
      initialize,
      writeFirstChunk,
    ),
    [admin, buffer],
    { commitment: 'finalized' },
  );
  await assert.rejects(applyUpgrade(target), /buffer does not hold the approved build/);
  const partial = await readBuffer(connection, buffer.publicKey);
  assert(partial && partial.binary.subarray(0, firstChunk.length).equals(firstChunk));
  assert.equal(partial.lamports, lamports);
  const funded = await payerBalance();
  // The selected build was replaced by an ELF with a different size and hash.
  const rebuilt = { ...target, binary: recovery, sha256: hashes[2] };
  assert.notEqual(recoveryBytes.length, partial.binary.length);
  await recoverUpgradeBuffer(rebuilt);
  const after = await payerBalance();
  const [closed] = await connection.getSignaturesForAddress(buffer.publicKey, { limit: 1 }, 'finalized');
  assert(closed && closed.err === null && closed.signature !== createSignature);
  const landed = await connection.getTransaction(closed.signature, { commitment: 'finalized' });
  assert(landed?.meta);
  assert.equal(after - funded, lamports - landed.meta.fee);
  assert.equal(await readBuffer(connection, buffer.publicKey), null);
  const deployed = await readProgram(connection, gachaProgram);
  assert(deployed?.binary.equals(deployedBefore.binary));
  report({
    createSignature,
    recoverSignature: closed.signature,
    before,
    funded,
    after,
    lamports,
    fee: landed.meta.fee,
  });

  const foreignBuffer = Keypair.generate();
  const foreignKey = join(scratch, 'foreign.json');
  writeFileSync(foreignKey, JSON.stringify(Array.from(foreignBuffer.secretKey)), { mode: 0o600, flag: 'wx' });
  const foreignAuthority = Keypair.generate().publicKey;
  const foreignSpace = 38;
  const foreignLamports = await rent(foreignSpace);
  const foreignSignature = await sendAndConfirmTransaction(
    connection,
    new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: foreignBuffer.publicKey,
        lamports: foreignLamports,
        space: foreignSpace,
        programId: LOADER,
      }),
      new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: foreignBuffer.publicKey, isSigner: false, isWritable: true },
          { pubkey: foreignAuthority, isSigner: false, isWritable: false },
        ],
        data: initialize.data,
      }),
    ),
    [admin, foreignBuffer],
    { commitment: 'finalized' },
  );
  const beforeRejected = await payerBalance();
  await assert.rejects(
    recoverUpgradeBuffer({ ...target, bufferKey: foreignKey }),
    /buffer belongs to another authority/,
  );
  assert.equal(await payerBalance(), beforeRejected);
  const unchanged = await readBuffer(connection, foreignBuffer.publicKey);
  assert(unchanged && unchanged.authority?.equals(foreignAuthority));
  assert.equal(unchanged.lamports, foreignLamports);
  console.log(
    JSON.stringify({ stage: 'reject-foreign-buffer', foreignSignature, lamports: foreignLamports }),
  );
} else if (stage === 'interrupt-normal') {
  // Ctrl-C during the upload. The operator then repeats the command, which is the stage-normal stage.
  // After a recovery the same key is used again, so its earlier transactions are not counted.
  const earlier = (await transactions()).length;
  const interrupt = async () => {
    for (;;) {
      const sent = await connection.getSignaturesForAddress(buffer.publicKey, {}, 'confirmed');
      if (sent.length >= earlier + 50) return process.kill(process.pid, 'SIGINT');
      await Bun.sleep(50);
    }
  };
  const [stopped] = await Promise.all([
    writeUpgradeBuffer(target).then(
      () => 'no error',
      (error: Error) => error.message,
    ),
    interrupt(),
  ]);
  assert.match(
    stopped,
    new RegExp(`^Buffer ${buffer.publicKey} is incomplete. Run the same command to resume`),
  );
  const after = await settledBalance();
  const partial = await readBuffer(connection, buffer.publicKey, admin.publicKey);
  assert(partial && partial.binary.length === normalBytes.length);
  const found = chunks(partial.binary);
  const written = chunks(normalBytes).filter((chunk, i) => chunk.equals(found[i])).length;
  assert(written > 0 && written < found.length, 'The upload was not interrupted');
  report({
    before,
    after,
    buffer: partial.lamports,
    actualFees: before - after - partial.lamports,
    writtenChunks: written,
    chunks: found.length,
    transactions: (await transactions()).length - earlier,
  });
} else if (stage === 'recover-normal') {
  const partial = await readBuffer(connection, buffer.publicKey, admin.publicKey);
  assert(partial && !partial.binary.equals(normalBytes), 'The upload was not interrupted');
  // The wrong key selects a buffer that does not exist. This must fail and leave the real one.
  const wrong = Keypair.generate();
  const wrongKey = join(scratch, 'wrong.json');
  writeFileSync(wrongKey, JSON.stringify(Array.from(wrong.secretKey)), { mode: 0o600, flag: 'wx' });
  const missing = await recoverUpgradeBuffer({ ...target, bufferKey: wrongKey }).then(
    () => 'no error',
    (error: Error) => error.message,
  );
  assert.equal(
    missing,
    `Buffer ${wrong.publicKey} does not exist. It has no transaction. Nothing was recovered`,
  );
  assert.equal(await payerBalance(), before);
  assert.equal((await readBuffer(connection, buffer.publicKey))?.lamports, partial.lamports);
  report({ step: 'recovery with the wrong key', missing, before, after: before, buffer: partial.lamports });

  await recoverUpgradeBuffer(target);
  assert.equal(await readBuffer(connection, buffer.publicKey), null);
  const after = await payerBalance();
  const [closed] = await transactions();
  const landed = await connection.getTransaction(closed.signature, { commitment: 'finalized' });
  assert(landed?.meta && landed.meta.err === null);
  assert.equal(after - before, partial.lamports - landed.meta.fee);
  report({
    step: 'recovery with the right key',
    signature: closed.signature,
    before,
    after,
    returned: partial.lamports,
    fee: landed.meta.fee,
  });
} else if (stage === 'stage-normal' || stage === 'stage-recovery') {
  const partial = await readBuffer(connection, buffer.publicKey);
  assert.equal(partial === null, recoveryStage, 'The normal stage resumes the interrupted buffer');
  const earlier = (await transactions()).length;
  await writeUpgradeBuffer(target);
  const written = await readBuffer(connection, buffer.publicKey);
  assert(written && written.binary.equals(recoveryStage ? recoveryBytes : normalBytes));
  assert.equal(written.lamports, await rent(written.binary.length + 37));
  const after = await payerBalance();
  const history = await transactions();
  if (partial) {
    const found = chunks(partial.binary);
    const missing = chunks(normalBytes).filter((chunk, i) => !chunk.equals(found[i])).length;
    const sent = history.length - earlier;
    assert(
      sent > 0 && sent <= missing,
      `The resumed upload sent ${sent} writes for ${missing} missing pieces`,
    );
    assert.equal(partial.lamports, written.lamports, 'The resumed upload must not fund the buffer again');
  }
  // The finished command can be repeated. It prints the buffer and sends nothing.
  await writeUpgradeBuffer(target);
  assert.equal(await payerBalance(), after);
  const costs = upgradePeakCosts(
    priorSpend,
    oldBytes.length,
    normalBytes.length,
    recoveryBytes.length,
    (size) => (128 + size) * 2_575,
  );
  report({
    firstWrite: history.at(-1)?.signature,
    lastWrite: history[0].signature,
    writes: history.length - earlier,
    before,
    after,
    buffer: written.lamports,
    actualFees: before - after - written.lamports + (partial?.lamports ?? 0),
    oldSize: oldBytes.length,
    normalSize: normalBytes.length,
    recoverySize: recoveryBytes.length,
    hashes,
    costs,
  });
  assert(
    costs.upgrade.peak <= 3_300_000_000 && costs.recovery.peak <= 3_300_000_000,
    'Devnet cost exceeds 3.3 SOL',
  );
} else {
  assert(stage === 'apply-normal' || stage === 'apply-recovery');
  const written = await readBuffer(connection, buffer.publicKey);
  assert(written);
  const signature = await applyUpgrade(target);
  assert(signature, 'missing upgrade signature');
  const landed = await connection.getTransaction(signature, { commitment: 'finalized' });
  assert(landed?.meta && landed.meta.err === null);
  const after = await payerBalance();
  const deployed = await readProgram(connection, gachaProgram);
  assert(deployed && deployed.binary.equals(recoveryStage ? recoveryBytes : normalBytes));
  await verifyGachaBuild(target, [target.sha256, recoveryStage ? 'recovery' : 'normal']);
  assert.equal(await readBuffer(connection, buffer.publicKey), null);
  const spill = written.lamports + deployedBefore.lamports - deployed.lamports;
  assert.equal(after - before, spill - landed.meta.fee);
  report({
    signature,
    before,
    after,
    spill,
    fee: landed.meta.fee,
    programDataBefore: deployedBefore.lamports,
    programDataAfter: deployed.lamports,
  });
}
