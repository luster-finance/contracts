import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';

/** Whether a call reaches the program. Its own error for the empty instruction also shows that it runs. */
export async function isCallable(connection: Connection, payer: Keypair, program: PublicKey) {
  const transaction = new Transaction().add(
    new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(0) }),
  );
  transaction.feePayer = payer.publicKey;
  transaction.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash;
  const { value } = await connection.simulateTransaction(transaction, [payer]);
  const logs = value.logs ?? [];
  const invoked = logs.some((line) => line.startsWith(`Program ${program} invoke`));
  return invoked && !logs.includes('Program is not deployed') && !logs.includes('Program is not cached');
}

/** Wait until every program runs. A slot number does not show that the validator accepted a program. */
export async function waitForPrograms(
  callable: (program: string) => Promise<boolean>,
  programs: readonly string[],
  { attempts = 30, delayMs = 500 } = {},
) {
  let waiting = [...programs];
  for (let attempt = 1; ; attempt++) {
    const results = await Promise.all(waiting.map((program) => callable(program).catch(() => false)));
    waiting = waiting.filter((_, i) => !results[i]);
    if (!waiting.length) return;
    if (attempt >= attempts) throw new Error(`Programs cannot be called: ${waiting.join(', ')}`);
    await sleep(delayMs);
  }
}

if (import.meta.main) {
  const [url, keypair, ...programs] = Bun.argv.slice(2);
  const connection = new Connection(url, 'confirmed');
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keypair, 'utf8')) as number[]));
  try {
    await waitForPrograms((program) => isCallable(connection, payer, new PublicKey(program)), programs);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
