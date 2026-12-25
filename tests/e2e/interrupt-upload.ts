import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Interrupt a running upload once `writes` of its transactions have landed, and return how it ended.
 * An upload that ends earlier, or does not get that far in time, fails the rehearsal instead of blocking it.
 */
export async function interruptUpload(
  upload: Promise<unknown>,
  landed: () => Promise<number>,
  {
    writes = 50,
    milliseconds = 120_000,
    interrupt = (): void => void process.kill(process.pid, 'SIGINT'),
  } = {},
) {
  let ended = false;
  let waiting = true;
  let count = 0;
  const outcome = upload
    .then(
      () => 'no error',
      (error: Error) => error.message,
    )
    .finally(() => (ended = true));
  const enough = async () => {
    while (waiting && (count = await landed()) < writes) await sleep(50);
  };
  // The limit also covers a request that is never answered.
  await Promise.race([enough(), outcome, sleep(milliseconds, undefined, { ref: false })]);
  waiting = false;
  const reached = count;
  // Without a running upload, nothing handles the signal and it would end this process.
  if (!ended) interrupt();
  const message = await outcome;
  if (reached < writes) throw new Error(`Only ${reached} of ${writes} writes landed. The upload: ${message}`);
  return message;
}
