import { expect, spyOn, test } from 'bun:test';
import { Connection, Keypair, SendTransactionError, SystemProgram, Transaction } from '@solana/web3.js';
import { NotAccepted, sendFresh } from './send-fresh';

const signer = Keypair.fromSeed(Buffer.alloc(32, 5));
const transfer = () =>
  new Transaction().add(
    SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: signer.publicKey, lamports: 1 }),
  );
const fast = { timeoutMs: 200, delayMs: 1 };

/** A chain that forgets a blockhash after 150 blocks, as a validator does. */
function chain() {
  const connection = new Connection('http://127.0.0.1:1');
  const state = {
    height: 1_000,
    landed: new Map<string, { slot: number; err: object | null }>(),
    /** Runs before each status is read. */
    onStatus: (_signature: string) => {},
  };
  const hashes = new Map<string, number>();
  const used: string[] = [];
  const blockhash = spyOn(connection, 'getLatestBlockhash').mockImplementation(async () => {
    const fresh = Keypair.generate().publicKey.toBase58();
    hashes.set(fresh, state.height);
    return { blockhash: fresh, lastValidBlockHeight: state.height + 150 };
  });
  spyOn(connection, 'getBlockHeight').mockImplementation(async () => state.height);
  spyOn(connection, 'getSignatureStatus').mockImplementation(async (signature) => {
    state.onStatus(signature);
    const found = state.landed.get(signature);
    return {
      context: { slot: state.height },
      value: found ? { ...found, confirmations: 1, confirmationStatus: 'confirmed' } : null,
    };
  });
  const send = spyOn(connection, 'sendRawTransaction').mockImplementation(async (raw) => {
    const { recentBlockhash } = Transaction.from(Buffer.from(raw as Uint8Array));
    if (state.height > hashes.get(recentBlockhash!)! + 150)
      throw new SendTransactionError({
        action: 'simulate',
        signature: '',
        transactionMessage: 'Transaction simulation failed: Blockhash not found',
      });
    used.push(recentBlockhash!);
    return 'signature';
  });
  return { connection, state, used, blockhash, send };
}

test('ten purchases that are further apart than a blockhash is valid are all sent', async () => {
  const { connection, state, used } = chain();
  state.onStatus = (signature) => state.landed.set(signature, { slot: state.height + 1, err: null });
  for (let i = 0; i < 10; i++) {
    expect(await sendFresh(connection, transfer(), signer, fast)).toBe(state.height + 1);
    state.height += 151;
  }
  expect(new Set(used).size).toBe(10);
});

test('a purchase that cannot take effect is not accepted', async () => {
  const preflight = chain();
  preflight.blockhash.mockResolvedValue({
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 1,
  });
  preflight.send.mockRejectedValue(
    new SendTransactionError({
      action: 'simulate',
      signature: '',
      transactionMessage: 'Transaction simulation failed: Blockhash not found',
    }),
  );
  const rejected = sendFresh(preflight.connection, transfer(), signer, fast);
  await expect(rejected).rejects.toThrow(NotAccepted);
  await expect(rejected).rejects.toThrow('Blockhash not found');

  const failed = chain();
  failed.state.onStatus = (signature) => failed.state.landed.set(signature, { slot: 1, err: { Custom: 1 } });
  await expect(sendFresh(failed.connection, transfer(), signer, fast)).rejects.toThrow(NotAccepted);

  const offline = chain();
  offline.blockhash.mockRejectedValue(new Error('offline'));
  await expect(sendFresh(offline.connection, transfer(), signer, fast)).rejects.toThrow(NotAccepted);
  expect(offline.send).not.toHaveBeenCalled();
});

test('after a lost reply the purchase is followed until it lands or expires', async () => {
  const lands = chain();
  lands.send.mockRejectedValue(new Error('socket closed'));
  let reads = 0;
  lands.state.onStatus = (signature) => {
    if (++reads === 5) lands.state.landed.set(signature, { slot: 77, err: null });
  };
  expect(await sendFresh(lands.connection, transfer(), signer, fast)).toBe(77);
  expect(lands.send).toHaveBeenCalledTimes(1);

  const expires = chain();
  expires.send.mockRejectedValue(new Error('socket closed'));
  expires.state.onStatus = () => (expires.state.height += 60);
  await expect(sendFresh(expires.connection, transfer(), signer, fast)).rejects.toThrow(
    'Transaction expired',
  );
});

test('without an answer from the chain the outcome stays unknown', async () => {
  const { connection, send } = chain();
  send.mockRejectedValue(new Error('socket closed'));
  spyOn(connection, 'getBlockHeight').mockRejectedValue(new Error('offline'));
  const error = await sendFresh(connection, transfer(), signer, fast).catch((reason: unknown) => reason);
  expect(error).not.toBeInstanceOf(NotAccepted);
  expect(String(error)).toContain('unknown');
});
