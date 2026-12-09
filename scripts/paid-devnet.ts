import type { TransactionInstruction } from '@solana/web3.js';
// Devnet operator for the paid draw (LUS-35).
//   bun scripts/paid-devnet.ts setup <quoteSignerPubkey> <treasuryWallet>
//     Funds the treasury to rent exemption, creates its Devnet USDC ATA, then creates or updates the config.
//   bun scripts/paid-devnet.ts verify <32-hex requestId> <quoteKeyFile>
//     Pays a small SOL quote signed by a local key (which must be the configured quote signer).
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import {
  associatedTokenAddress,
  drawPaidInstructions,
  encodeQuote,
  initializePaidInstruction,
  nativeMint,
  paidConfigAddress,
  paidInventoryAddress,
  programId,
  readInventory,
  readPaidConfig,
  readPaidDraw,
  updatePaidConfigInstruction,
} from '../client/coin-nft.mjs';
import clusters from '../client/clusters.json' with { type: 'json' };

export const devnetUsdc = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const readKey = (path: string | undefined) => {
  assert.ok(path, 'Provide the signing key path');
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
};
const conn = new Connection(clusters.devnet.rpc, 'confirmed');
assert.equal(await conn.getGenesisHash(), clusters.devnet.genesisHash);
assert.ok((await conn.getAccountInfo(programId))?.executable, 'Missing Devnet executable ' + programId);
const payer = readKey(process.env.DEMO_PAYER);
const send = (...instructions: TransactionInstruction[]) =>
  sendAndConfirmTransaction(conn, new Transaction().add(...instructions), [payer], {
    commitment: 'finalized',
    preflightCommitment: 'confirmed',
  });
const [command, ...args] = process.argv.slice(2);

if (command === 'setup') {
  const quoteSigner = new PublicKey(args[0]);
  const treasury = new PublicKey(args[1]);
  const out: Record<string, string | Awaited<ReturnType<typeof readInventory>>> = {
    programId: programId.toBase58(),
    config: paidConfigAddress.toBase58(),
    inventory: paidInventoryAddress.toBase58(),
    quoteSigner: quoteSigner.toBase58(),
    treasury: treasury.toBase58(),
  };
  const floor = 50_000_000;
  const balance = await conn.getBalance(treasury);
  if (balance < floor) {
    out.fundSignature = await send(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: treasury,
        lamports: floor - balance,
      }),
    );
  }
  const ata = associatedTokenAddress(treasury, devnetUsdc, TOKEN_PROGRAM_ID);
  out.treasuryUsdc = ata.toBase58();
  if (!(await conn.getAccountInfo(ata))) {
    out.ataSignature = await send(
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        ata,
        treasury,
        devnetUsdc,
        TOKEN_PROGRAM_ID,
      ),
    );
  }
  const config = await readPaidConfig(conn);
  if (!config) {
    out.initializeSignature = await send(
      await initializePaidInstruction(conn, payer.publicKey, quoteSigner, treasury),
    );
  } else if (!config.quoteSigner.equals(quoteSigner) || !config.treasury.equals(treasury)) {
    out.updateSignature = await send(
      await updatePaidConfigInstruction(conn, payer.publicKey, quoteSigner, treasury),
    );
  }
  const final = await readPaidConfig(conn);
  assert.ok(final && final.quoteSigner.equals(quoteSigner) && final.treasury.equals(treasury));
  out.admin = final.admin.toBase58();
  out.paidInventory = await readInventory(conn, paidInventoryAddress);
  console.log(JSON.stringify(out, null, 2));
} else if (command === 'verify') {
  assert.match(args[0] ?? '', /^[0-9a-f]{32}$/i, 'Supply a 32-hex-digit request ID. Reuse it on retries.');
  const requestId = new Uint8Array(Buffer.from(args[0], 'hex'));
  const quoteKey = readKey(args[1]);
  const config = await readPaidConfig(conn);
  assert.ok(
    config && config.quoteSigner.equals(quoteKey.publicKey),
    'Local key is not the configured quote signer',
  );
  let drawSignature;
  let coin = await readPaidDraw(conn, payer.publicKey, requestId);
  if (!coin) {
    const quote = encodeQuote({
      buyer: payer.publicKey,
      mint: nativeMint,
      amount: 1_000_000n,
      treasury: config.treasury,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      requestId,
    });
    const der = Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      quoteKey.secretKey.subarray(0, 32),
    ]);
    const signature = sign(null, quote, createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
    try {
      drawSignature = await send(
        ...(await drawPaidInstructions(conn, { quote, signature, quoteSigner: quoteKey.publicKey })),
      );
    } catch (err) {
      if (!(await readPaidDraw(conn, payer.publicKey, requestId))) throw err;
    }
    coin = await readPaidDraw(conn, payer.publicKey, requestId);
  }
  assert.ok(coin, 'Finalized paid receipt is unavailable');
  console.log(
    JSON.stringify(
      {
        requestId: args[0],
        drawSignature,
        ...coin,
        amount: coin.amount.toString(),
        paidInventory: await readInventory(conn, paidInventoryAddress),
      },
      null,
      2,
    ),
  );
} else {
  throw new Error(
    'Usage: paid-devnet.ts setup <quoteSigner> <treasury> | verify <requestIdHex> <quoteKeyFile>',
  );
}
