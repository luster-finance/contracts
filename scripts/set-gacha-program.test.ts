import { afterAll, beforeEach, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const other = Keypair.generate().publicKey.toBase58();
const lock = '.set-gacha-program.lock';
/** Run `action` when the script calls this node:fs function for the temporary file of `path`. */
const on = (call: 'writeFileSync' | 'renameSync' | 'rmSync', path: string, action: string) => `{
    const original = fs.${call};
    fs.${call} = (path, ...rest) => {
      if (path === '${path}.tmp') { ${action} }
      return original(path, ...rest);
    };
  }`;
const fail = (reason: string) => `throw new Error('${reason}');`;

/** Change the copy to the program ID `next`, with these changes to node:fs. */
function run(...changes: string[]) {
  writeFileSync(
    preload,
    `import fs from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    ${changes.join('\n')}
    syncBuiltinESMExports();`,
  );
  // Bun does not apply a changed node:fs to named imports, so Node runs the script here.
  const { exitCode, stderr, pid } = Bun.spawnSync(['node', '--import', preload, script, next], { cwd: copy });
  const changed = files.filter((file) => readFileSync(join(copy, file), 'utf8').includes(next));
  const left = readdirSync(copy, { recursive: true }).filter((file) => /\.(tmp|lock)$/.test(String(file)));
  return { exitCode, stderr: stderr.toString(), pid, changed, left };
}

test('changes every file and leaves no temporary file', () => {
  expect(run()).toMatchObject({ exitCode: 0, stderr: '', changed: files, left: [] });
});

test('a failed write leaves every file as it was', () => {
  const { exitCode, stderr, changed, left } = run(on('writeFileSync', files[2], fail('No space')));
  expect({ exitCode, changed, left }).toEqual({ exitCode: 1, changed: [], left: [] });
  expect(stderr).toContain('No space');
  expect(stderr).not.toContain('git diff');
});

test('a failed rename removes the temporary files and says what to restore', () => {
  const { exitCode, stderr, changed, left } = run(on('renameSync', files[2], fail('No space')));
  expect({ exitCode, changed, left }).toEqual({ exitCode: 1, changed: files.slice(0, 2), left: [] });
  expect(stderr).toContain('2 of 6 files already have the new program ID. Compare them with git diff');
  expect(stderr).toContain('No space');
});

// If this breaks, the operator has files with two program IDs and sees neither the cause nor how to restore them.
test('a temporary file that cannot be removed hides neither the error nor what to restore', () => {
  const { exitCode, stderr, changed, left } = run(
    on('renameSync', files[2], fail('Rename refused')),
    on('rmSync', files[2], fail('Removal refused')),
  );
  expect({ exitCode, changed, left }).toEqual({
    exitCode: 1,
    changed: files.slice(0, 2),
    left: [files[2] + '.tmp'],
  });
  expect(stderr).toContain('2 of 6 files already have the new program ID. Compare them with git diff');
  expect(stderr).toContain('Rename refused');
  expect(stderr).toContain(`Could not remove ${files[2]}.tmp`);
});

// If this breaks, two runs mix their program IDs, or one reports success and the other undoes its change.
test('a run that starts during another one stops and changes nothing', () => {
  // Two more runs, so the test also sees a refused run that removes the lock of the first one.
  const start = `let refusal;
  for (let i = 0; i < 2; i++) {
    const { status, stderr } = spawnSync(process.execPath, ['${script}', '${other}'], { encoding: 'utf8' });
    refusal = stderr;
    console.error('Later run ended with', status, stderr);
  }
  const [, command] = /\`(ps [^\`]+)\`/.exec(refusal);
  console.error('Holder:', spawnSync(command, { shell: true, encoding: 'utf8' }).stdout);`;
  const { exitCode, stderr, pid, changed, left } = run(on('writeFileSync', files[0], start));
  expect(Array.from(stderr.matchAll(/Later run ended with (\d)/g), ([, code]) => code)).toEqual(['1', '1']);
  expect(stderr.split(`process ${pid}, which sets ${next}`)).toHaveLength(3);
  // The command in the message must show a run that is still alive.
  expect(stderr).toMatch(/Holder: .*set-gacha-program/);
  expect({ exitCode, changed, left }).toEqual({ exitCode: 0, changed: files, left: [] });
});

// If this breaks, a killed run blocks every later one without a reason, or its half of the change goes unnoticed.
test('after a killed run the next one says whose lock is left and how to go on', () => {
  // This change was there before the run, so the operator must be able to keep it.
  const anchor = join(copy, 'Anchor.toml');
  writeFileSync(anchor, readFileSync(anchor, 'utf8') + '# Not committed yet\n');
  const previous: string = JSON.parse(readFileSync(join(copy, 'client/idl/gacha.json'), 'utf8')).address;
  const killed = run(on('renameSync', files[2], `process.kill(process.pid, 'SIGKILL');`));
  expect(killed.changed).toEqual(files.slice(0, 2));
  expect(killed.left).toContain(lock);

  const blocked = run();
  expect({ exitCode: blocked.exitCode, changed: blocked.changed }).toEqual({
    exitCode: 1,
    changed: files.slice(0, 2),
  });
  expect(blocked.stderr).toContain(`process ${killed.pid}, which sets ${next}`);
  expect(blocked.stderr).toContain(`If \`ps -p ${killed.pid} -o args=\` does not show set-gacha-program`);
  expect(blocked.stderr).toContain(`undo only the changes that put in ${next}`);
  expect(blocked.stderr).toContain(`delete ${lock}`);

  // These are the steps of that message.
  for (const file of killed.changed.map((name) => join(copy, name)))
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(next, previous));
  rmSync(join(copy, lock));
  expect(run()).toMatchObject({ exitCode: 0, changed: files, left: [] });
  expect(readFileSync(anchor, 'utf8')).toEndWith('# Not committed yet\n');
});

// If this breaks, the operator sees an error about a missing file and cannot tell whether anything was changed.
test('a lock that disappears while it is read says to run again', () => {
  symlinkSync(`1:${other}`, join(copy, lock));
  const { exitCode, stderr, changed, left } = run(`{
    const original = fs.readlinkSync;
    fs.readlinkSync = (path, ...rest) => {
      fs.rmSync(path);
      return original(path, ...rest);
    };
  }`);
  expect({ exitCode, changed, left }).toEqual({ exitCode: 1, changed: [], left: [] });
  expect(stderr).toContain('Nothing was changed. The earlier run ended just now. Run this again');
  expect(stderr).not.toContain('ENOENT');
});
