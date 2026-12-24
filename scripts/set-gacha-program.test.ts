import { afterAll, beforeEach, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Keypair } from '@solana/web3.js';

const files = [
  'programs/gacha/src/lib.rs',
  'Anchor.toml',
  'client/idl/gacha.json',
  'client/types/gacha.ts',
  'docs/TECHNOLOGY.md',
  'tests/fixtures/ecvrf-contract.json',
];
const script = resolve('scripts/set-gacha-program.ts');
const parent = mkdtempSync(join(tmpdir(), 'luster-program-'));
const copy = join(parent, 'copy');
const preload = join(parent, 'fail.mjs');
afterAll(() => rmSync(parent, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(copy, { recursive: true, force: true });
  for (const file of files) cpSync(file, join(copy, file));
});

const next = Keypair.generate().publicKey.toBase58();
/** Change the copy, and let one file system call fail for one file. */
function run(call: 'writeFileSync' | 'renameSync', path: string) {
  writeFileSync(
    preload,
    `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.${call};
    fs.${call} = (path, ...rest) => {
      if (path === '${path}.tmp') throw new Error('No space');
      return original(path, ...rest);
    };
    syncBuiltinESMExports();`,
  );
  // Bun does not apply a changed node:fs to named imports, so Node runs the script here.
  const { exitCode, stderr } = Bun.spawnSync(['node', '--import', preload, script, next], { cwd: copy });
  const changed = files.filter((file) => readFileSync(join(copy, file), 'utf8').includes(next));
  const left = readdirSync(copy, { recursive: true }).filter((file) => String(file).endsWith('.tmp'));
  return { exitCode, stderr: stderr.toString(), changed, left };
}

test('changes every file and leaves no temporary file', () => {
  expect(run('renameSync', 'none')).toEqual({ exitCode: 0, stderr: '', changed: files, left: [] });
});

test('a failed write leaves every file as it was', () => {
  const { exitCode, stderr, changed, left } = run('writeFileSync', files[2]);
  expect({ exitCode, changed, left }).toEqual({ exitCode: 1, changed: [], left: [] });
  expect(stderr).toContain('No space');
  expect(stderr).not.toContain('git diff');
});

test('a failed rename removes the temporary files and says what to restore', () => {
  const { exitCode, stderr, changed, left } = run('renameSync', files[2]);
  expect({ exitCode, changed, left }).toEqual({ exitCode: 1, changed: files.slice(0, 2), left: [] });
  expect(stderr).toContain('2 of 6 files already have the new program ID. Compare them with git diff');
  expect(stderr).toContain('No space');
});
