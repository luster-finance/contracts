// A fixed pool with throwaway keys on a local validator, for measurements.
import { randomBytes } from 'node:crypto';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { ed25519 } from '@noble/curves/ed25519';
import {
  ComputeBudgetProgram,
  Keypair,
  Transaction,
  type Connection,
  type PublicKey,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  configureEcvrfInstruction,
  digest,
  encodeEcvrfQuote,
  encodeTimedRequestId,
  initializeInventory,
  inventorySize,
  machineTicket,
  poolAddress,
  requestEcvrfInstructions,
  seedInstruction,
} from '../client/gacha.mjs';
import { initializePaidInstruction, nativeMint } from '../client/payments.mjs';
import { sendFresh } from './send-fresh';

/** Create the pool with its coins and register the prover. `admin` is also the treasury. */
export async function prepareLocalPool(
  connection: Connection,
  admin: Keypair,
  { deployment, proverSeed, quoteKey }: { deployment: string; proverSeed: Uint8Array; quoteKey: Uint8Array },
) {
  const send = (...instructions: TransactionInstruction[]) =>
    sendFresh(
      connection,
      new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ...instructions),
      admin,
    );
  const { publicKey } = admin;
  const signer = Keypair.fromSeed(quoteKey).publicKey;
  await send(await initializePaidInstruction(connection, publicKey, signer, publicKey));
  await send(await initializeInventory(connection, publicKey));
  for (let serial = 1; serial <= inventorySize; serial += 2)
    await send(
      ...(await Promise.all(
        [serial, serial + 1].map((n) =>
          seedInstruction(connection, publicKey, n, `Coin ${n}`, digest(String(n))),
        ),
      )),
    );
  const vrfKey = Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex');
  await send(await configureEcvrfInstruction(connection, publicKey, poolAddress, deployment, vrfKey));
}

/** The instructions of a purchase whose quote expires after `seconds`, and its ticket. */
export async function quotePurchase(
  connection: Connection,
  {
    buyer,
    quoteKey,
    lamports,
    seconds,
  }: { buyer: PublicKey; quoteKey: Uint8Array; lamports: number; seconds: number },
) {
  const expiresAt = Math.floor(Date.now() / 1_000) + seconds;
  const requestId = encodeTimedRequestId(expiresAt, randomBytes(8));
  const quote = await encodeEcvrfQuote(connection, poolAddress, {
    buyer,
    mint: nativeMint,
    amount: lamports,
    expiresAt,
    requestId,
  });
  const instructions = await requestEcvrfInstructions(connection, poolAddress, buyer, requestId, {
    quote,
    signature: ed25519.sign(quote, quoteKey),
    quoteSigner: Keypair.fromSeed(quoteKey).publicKey,
  });
  return { ticket: machineTicket(poolAddress, buyer, requestId).toBase58(), expiresAt, instructions };
}
