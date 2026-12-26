import { afterAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import clusters from '../client/clusters.json' with { type: 'json' };
import { digest } from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { inventoryHash } from './gacha-pool.ts';

// Every test starts the script, which takes seconds on a busy machine.
setDefaultTimeout(20_000);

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

/** The inventory hash of the saved files. `metadata` prints it, and the operator approves it. */
const approvedHash = () =>
  inventoryHash(
    Array.from({ length: 100 }, (_, i) => {
      const file = join(directory, String(i + 1).padStart(2, '0') + '.json');
      return { serial: i + 1, name: '', uri: '', metadataSha256: digest(readFileSync(file)).toString('hex') };
    }),
  );

const script = resolve('scripts/gacha-devnet.ts');
const workspace = join(directory, 'workspace');
const recordPath = join(workspace, 'client/inventory-devnet.json');
const journalFolder = join(workspace, '.demo');
const records = join(journalFolder, 'inventory-mints');
const answersPath = join(directory, 'answers.json');
const offline = join(directory, 'offline.ts');
// The live metadata comes from the folder of this test. A Devnet method gets the answer from the file, if there is one.
// Every other request fails.
writeFileSync(
  offline,
  `import { existsSync, readFileSync } from 'node:fs';
  const answers = existsSync('${answersPath}') ? JSON.parse(readFileSync('${answersPath}', 'utf8')) : {};
  globalThis.fetch = async (uri, init) => {
    const { id, method } = init?.body ? JSON.parse(init.body) : {};
    if (method in answers) return Response.json({ jsonrpc: '2.0', id, result: answers[method] });
    if (!String(uri).startsWith('${base}/')) throw new Error('Blocked request to ' + uri);
    const type = String(uri).endsWith('.webp') ? 'image/webp' : 'application/json';
    const file = Bun.file(${JSON.stringify(directory)} + String(uri).slice(${base.length}));
    return new Response(await file.arrayBuffer(), { headers: { 'content-type': type } });
  };`,
);

/** Run the script without a key, in an empty folder and without a network. */
async function run(...args: string[]) {
  const child = Bun.spawn(['bun', '--env-file=/dev/null', '--preload', offline, script, ...args], {
    cwd: workspace,
    env: { PATH: process.env.PATH },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}
const check = () => run('metadata', directory);

beforeEach(() => {
  mkdirSync(join(directory, 'images'), { recursive: true });
  mkdirSync(join(workspace, 'client'), { recursive: true });
  for (const path of [recordPath, answersPath, journalFolder]) rmSync(path, { recursive: true, force: true });
  writeFileSync(join(directory, 'images/coin.webp'), 'RIFF\0\0\0\0WEBP');
  save('collection', { name: 'Luster Coin Pack' });
  for (let serial = 1; serial <= 100; serial++) save(String(serial).padStart(2, '0'));
});

test('accepts the coin pack metadata from a local directory', async () => {
  // Three bytes for each character: 63 bytes pass although the name has 21 characters.
  save('07', { name: '金'.repeat(21) });
  const { code, stdout } = await check();
  expect(stdout).toBe(`Verified 100 metadata records and 1 images. Inventory hash: ${approvedHash()}\n`);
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

const program = 'ab'.repeat(32);

test.each(['initialize', 'seed'])('%s needs both approved hashes', async (command) => {
  const [none, one, three] = await Promise.all([
    run(command),
    run(command, program),
    run(command, program, 'cd'.repeat(32), 'extra'),
  ]);
  expect(none.stderr).toContain('Pass the approved SHA-256');
  expect(one.stderr).toContain('Pass the approved inventory hash');
  expect(three.stderr).toContain('Too many arguments');
});

test.each(['initialize', 'seed'])('%s compares the live metadata with the approved hash', async (command) => {
  const [other, same] = await Promise.all([
    run(command, program, 'cd'.repeat(32)),
    run(command, program, approvedHash()),
  ]);
  expect(other.stderr).toContain('not the approved inventory');
  expect(other.code).not.toBe(0);
  // The approved coins get as far as the first request to Devnet.
  expect(same.stderr).toContain('Blocked request to https://api.devnet.solana.com');
  expect(same.stderr).not.toContain('not the approved inventory');
});

test.each(['initialize', 'seed', 'verify'])('%s stops at the record of another program', async (command) => {
  writeFileSync(recordPath, JSON.stringify({ program: '11111111111111111111111111111111' }));
  const { code, stderr } = await run(command, ...(command === 'verify' ? [] : [program, program]));
  expect(stderr).toContain('records the coins of another program ID. Rename that record first');
  expect(code).not.toBe(0);
});

/** Let the commands get past the checks of the cluster and the program. Every account is an empty program. */
function answerDevnet() {
  const account = { executable: true, owner: '11111111111111111111111111111111', lamports: 1, rentEpoch: 0 };
  writeFileSync(
    answersPath,
    JSON.stringify({
      getGenesisHash: clusters.devnet.genesisHash,
      getAccountInfo: { context: { slot: 1 }, value: { ...account, data: ['', 'base64'] } },
    }),
  );
}

// If this breaks, the operator loses the signatures of the new pool or finds them mixed with those of another one.
test.each(['initialize', 'seed'])('%s keeps its journal for this cluster and program', async (command) => {
  answerDevnet();
  // A damaged journal stops the command only if it is the one that the command reads.
  const journal = join('inventory-mints', `${clusters.devnet.genesisHash}-${idl.address}.json`);
  mkdirSync(records, { recursive: true });
  writeFileSync(join(journalFolder, journal), '{"1": "own co');
  const { code, stderr } = await run(command, program, approvedHash());
  expect(stderr).toContain(`Cannot read the creation signatures in ${join('.demo', journal)}`);
  expect(stderr).not.toContain('Set PRIVATE_KEY or DEMO_PAYER');
  expect(code).not.toBe(0);
});

test.each(['initialize', 'seed'])(
  '%s makes the folder of its journal before it needs a key',
  async (command) => {
    answerDevnet();
    expect((await run(command, program, approvedHash())).stderr).toContain('Set PRIVATE_KEY or DEMO_PAYER');
    expect(existsSync(records)).toBe(true);
  },
);

const fileInPlace = () => writeFileSync(journalFolder, 'a file in place of the folder');
const readOnlyFolder = () => {
  mkdirSync(records, { recursive: true });
  chmodSync(records, 0o555);
};

// If this breaks, the operator pays for a transaction whose signature cannot be saved.
test.each([
  ['initialize', 'a file is in place of its folder', fileInPlace, /EEXIST|ENOTDIR/],
  ['seed', 'a file is in place of its folder', fileInPlace, /EEXIST|ENOTDIR/],
  ['initialize', 'its folder is read-only', readOnlyFolder, /EACCES/],
  ['seed', 'its folder is read-only', readOnlyFolder, /EACCES/],
])('%s sends nothing when it cannot save its journal, because %s', async (command, _, prepare, reason) => {
  answerDevnet();
  prepare();
  const { code, stderr } = await run(command, program, approvedHash());
  expect(stderr).toMatch(reason);
  expect(stderr).toContain('Nothing was sent. Make .demo/inventory-mints a writable folder');
  expect(stderr).not.toContain('Set PRIVATE_KEY or DEMO_PAYER');
  expect(code).not.toBe(0);
});

// If this breaks, nobody can check the pool from a checkout that they cannot write to.
test('verify reads the pool without writing to the checkout', async () => {
  answerDevnet();
  chmodSync(workspace, 0o555);
  const { stderr } = await run('verify').finally(() => chmodSync(workspace, 0o755));
  // Devnet answers that no pool exists, so verify got as far as reading it.
  expect(stderr).toContain('undefined !== 100');
  expect(existsSync(journalFolder)).toBe(false);
});
