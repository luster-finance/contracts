import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { readFileSync } from 'node:fs';

export function devnetPayer({ DEMO_PAYER, PRIVATE_KEY }: NodeJS.ProcessEnv = process.env): Keypair {
  if (DEMO_PAYER) {
    try {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(DEMO_PAYER, 'utf8'))));
    } catch {
      throw new Error(
        'Invalid Devnet DEMO_PAYER: provide a readable Solana keypair file or clear it to use PRIVATE_KEY',
      );
    }
  }
  if (!PRIVATE_KEY) throw new Error('Set PRIVATE_KEY or DEMO_PAYER in .env');
  try {
    return Keypair.fromSecretKey(bs58.decode(PRIVATE_KEY));
  } catch {
    throw new Error('Invalid Devnet PRIVATE_KEY: expected a base58-encoded 64-byte Solana keypair');
  }
}
