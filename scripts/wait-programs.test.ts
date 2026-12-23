import { expect, spyOn, test } from 'bun:test';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { isCallable, waitForPrograms } from './wait-programs';

const program = new PublicKey('3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4');

test('only a call that reaches the program counts', async () => {
  const connection = new Connection('http://127.0.0.1:1');
  spyOn(connection, 'getLatestBlockhash').mockResolvedValue({
    blockhash: PublicKey.default.toBase58(),
    lastValidBlockHeight: 1,
  });
  const simulate = spyOn(connection, 'simulateTransaction');
  const invoke = `Program ${program} invoke [1]`;
  for (const [logs, expected] of [
    [
      [invoke, 'Program log: AnchorError occurred.', `Program ${program} failed: custom program error: 0x65`],
      true,
    ],
    // The lines of a validator that could not verify the program.
    [[invoke, 'Program is not deployed', `Program ${program} failed: Unsupported program id`], false],
    [[invoke, 'Program is not cached'], false],
    [[], false],
  ] as const) {
    simulate.mockResolvedValue({ context: { slot: 1 }, value: { err: {}, logs: [...logs] } } as never);
    expect(await isCallable(connection, Keypair.generate(), program)).toBe(expected);
  }
});

test('the wait repeats only what is not callable and names it at the end', async () => {
  const calls: string[] = [];
  let ready = 0;
  await waitForPrograms(
    async (name) => {
      calls.push(name);
      return name === 'a' || ++ready > 2;
    },
    ['a', 'b'],
    { delayMs: 0 },
  );
  expect(calls).toEqual(['a', 'b', 'b', 'b']);
  const never = async (name: string) => {
    if (name === 'c') throw new Error('RPC is down');
    return name === 'a';
  };
  await expect(waitForPrograms(never, ['a', 'b', 'c'], { attempts: 2, delayMs: 0 })).rejects.toThrow(
    'Programs cannot be called: b, c',
  );
});
