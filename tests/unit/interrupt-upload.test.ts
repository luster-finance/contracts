import { expect, test } from 'bun:test';
import { interruptUpload } from '../e2e/interrupt-upload.ts';

/** An upload that runs until it is interrupted. */
function running() {
  const { promise, reject } = Promise.withResolvers<never>();
  let interrupts = 0;
  return {
    promise,
    interrupts: () => interrupts,
    interrupt: () => {
      interrupts++;
      reject(new Error('incomplete'));
    },
  };
}

test('an upload is interrupted once after enough writes', async () => {
  const upload = running();
  let landed = 0;
  const message = await interruptUpload(upload.promise, async () => (landed += 25), upload);
  expect(message).toBe('incomplete');
  expect(landed).toBe(50);
  expect(upload.interrupts()).toBe(1);
});

test('an upload that fails before enough writes ends the wait without a signal', async () => {
  const { promise, interrupt, interrupts } = running();
  const polled = Promise.withResolvers<void>();
  const landed = async () => (polled.resolve(), 3);
  const upload = Promise.race([promise, polled.promise.then(() => Promise.reject(new Error('no funds')))]);
  const failed = interruptUpload(upload, landed, { interrupt });
  await expect(failed).rejects.toThrow('Only 3 of 50 writes landed. The upload: no funds');
  expect(interrupts()).toBe(0);
});

test.each([
  ['makes no progress', async () => 3, 3],
  ['cannot be read', () => new Promise<number>(() => {}), 0],
])('an upload that %s is interrupted at the time limit', async (_, landed, count) => {
  const upload = running();
  const stuck = interruptUpload(upload.promise, landed, { ...upload, milliseconds: 100 });
  await expect(stuck).rejects.toThrow(`Only ${count} of 50 writes landed. The upload: incomplete`);
  expect(upload.interrupts()).toBe(1);
});
