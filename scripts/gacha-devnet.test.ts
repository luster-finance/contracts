import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = 'https://testnet.luster.finance/inventory';
const directory = mkdtempSync(join(tmpdir(), 'luster-metadata-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const traits = {
  Issuer: 'Luster',
  Culture: 'Greek',
  Period: 'Classical',
  Denomination: 'Tetradrachm',
  Metal: 'Silver',
  Motif: 'Owl',
  Edition: 'Luster Coin Pack',
  Status: 'Fictional demo coin',
};
const letters = (serial: number) => String(serial).replace(/\d/g, (digit) => 'ABCDEFGHIJ'[Number(digit)]);

function save(file: string, change: { name?: string; attributes?: Record<string, string | number> } = {}) {
  const attributes = { ...traits, ...change.attributes };
  writeFileSync(
    join(directory, file + '.json'),
    JSON.stringify({
      name: change.name ?? 'Theron Owl ' + letters(Number(file)),
      schema: 'luster.demo-coin',
      description: 'A fictional coin.',
      image: base + '/images/coin.webp',
      size: 100,
      properties: { files: [{ uri: base + '/images/coin.webp', type: 'image/webp' }] },
      attributes: Object.entries(attributes).map(([trait_type, value]) => ({ trait_type, value })),
    }),
  );
}

async function check() {
  const run = Bun.spawn(['bun', 'scripts/gacha-devnet.ts', 'metadata', directory], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

beforeEach(() => {
  mkdirSync(join(directory, 'images'), { recursive: true });
  writeFileSync(join(directory, 'images/coin.webp'), 'RIFF\0\0\0\0WEBP');
  save('collection', { name: 'Luster Coin Pack' });
  for (let serial = 1; serial <= 100; serial++) save(String(serial).padStart(2, '0'));
});

test('accepts the coin pack metadata from a local directory', async () => {
  // Three bytes for each character: 63 bytes pass although the name has 21 characters.
  save('07', { name: '金'.repeat(21) });
  const { code, stdout } = await check();
  expect(stdout).toStartWith('Verified 100 metadata records and 1 images. Inventory hash: ');
  expect(code).toBe(0);
});

test.each([
  ['a previous collection name', 'collection', { name: 'Luster Demo Edition' }, 'Luster Coin Pack'],
  ['a Serial attribute', '07', { attributes: { Serial: 7 } }, 'has a Serial attribute'],
  ['a previous edition', '07', { attributes: { Edition: 'Demo' } }, 'Luster Coin Pack'],
  ['another status', '07', { attributes: { Status: 'Real coin' } }, 'Fictional demo coin'],
  ['a missing trait', '07', { attributes: { Motif: '' } }, 'Motif'],
  ['a numbered name', '07', { name: 'Theron Owl #07' }, 'ends with a number'],
  ['a name over 64 bytes', '07', { name: '金'.repeat(22) }, 'has an invalid name length'],
  ['a repeated name', '07', { name: 'Theron Owl ' + letters(8) }, '99 !== 100'],
])('rejects %s', async (_, file, change, message) => {
  save(file, change);
  const { code, stderr } = await check();
  expect(stderr).toContain(message);
  expect(code).not.toBe(0);
});
