import { expect, test } from 'bun:test';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devnetPayer } from './devnet-payer.ts';

test('selects the Devnet payer from PRIVATE_KEY or an explicit keypair file', () => {
  const payer = Keypair.generate();
  const override = Keypair.generate();
  const privateKey = bs58.encode(payer.secretKey);
  const cwd = mkdtempSync(join(tmpdir(), 'devnet-payer-'));
  const path = join(cwd, 'payer.json');
  try {
    writeFileSync(path, JSON.stringify(Array.from(override.secretKey)), { mode: 0o600 });
    expect(devnetPayer({ PRIVATE_KEY: privateKey }).publicKey.equals(payer.publicKey)).toBe(true);
    expect(
      devnetPayer({ DEMO_PAYER: path, PRIVATE_KEY: privateKey }).publicKey.equals(override.publicKey),
    ).toBe(true);
    expect(() => devnetPayer({ DEMO_PAYER: join(cwd, 'missing'), PRIVATE_KEY: privateKey })).toThrow(
      'Invalid Devnet DEMO_PAYER',
    );
    expect(() => devnetPayer({ PRIVATE_KEY: 'invalid input' })).toThrow('Invalid Devnet PRIVATE_KEY');
    expect(() => devnetPayer({})).toThrow('Set PRIVATE_KEY or DEMO_PAYER');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
