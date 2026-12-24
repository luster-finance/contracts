import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'contracts-check-push-'));
const script = join(import.meta.dir, 'check-push.ts');
const zero = '0'.repeat(40);
const env = { ...process.env };
for (const name of Bun.spawnSync(['git', 'rev-parse', '--local-env-vars'])
  .stdout.toString()
  .trim()
  .split('\n')) {
  delete env[name];
}
let main: string;

function git(...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { cwd, env });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function commit(path: string) {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  // Bun reads package.json when it starts in this repository.
  writeFileSync(file, path.endsWith('.json') ? '{}\n' : 'change\n');
  git('add', '--', path);
  git('commit', '-qm', `Change ${path}`);
  return git('rev-parse', 'HEAD');
}

function planned(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, script, '--list', ...args], { cwd, env });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim().split('\n');
}

function update(local: string, remote: string, branch = 'topic') {
  return `refs/heads/${branch} ${local} refs/heads/${branch} ${remote}\n`;
}

function hook(input: string) {
  const result = Bun.spawnSync([process.execPath, script, '--list', '--hook'], {
    cwd,
    env,
    stdin: Buffer.from(input),
  });
  expect(result.exitCode).toBe(0);
  return { checks: result.stdout.toString().trim().split('\n'), warning: result.stderr.toString() };
}

beforeAll(() => {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Hook Test');
  git('config', 'user.email', 'hook-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  main = commit('README.md');
  git('update-ref', 'refs/remotes/origin/main', main);
  git('switch', '-qc', 'topic');
});

afterAll(() => rmSync(cwd, { recursive: true, force: true }));

test.each([
  ['docs/guide with spaces.md', ['No push checks.']],
  ['docs/TECHNOLOGY.md', ['bun test scripts']],
  [
    'client/example.mts',
    [
      'bun scripts/emit-clients.ts --check',
      'bun test tests/unit',
      'bun test indexer',
      'bun test scripts',
      'bun test settler',
    ],
  ],
  ['scripts/example.ts', ['bun test scripts', 'bun test settler']],
  ['indexer/example.ts', ['bun test tests/unit', 'bun test indexer']],
  ['settler/example.ts', ['bun test scripts', 'bun test settler']],
  ['tests/unit/example.test.ts', ['bun test tests/unit']],
  ['tests/e2e/example.ts', ['bun run typecheck']],
  ['programs/gacha/src/example.rs', ['cargo test --workspace --locked']],
  ['programs/gacha/src/lib.rs', ['bun test scripts', 'cargo test --workspace --locked']],
  ['Anchor.toml', ['bun test scripts', 'cargo test --workspace --locked']],
  ['tests/integration/example.rs', ['cd tests/integration && cargo fmt --check']],
  ['tests/fixtures/ecvrf-invalid-points.rs', ['cargo test --workspace --locked']],
  ['tests/fixtures/gacha-cpi/src/lib.rs', ['No push checks.']],
  ['tests/fixtures/ecvrf-probe/Cargo.lock', ['No push checks.']],
  [
    'tests/fixtures/ecvrf-probe/example.json',
    ['bun test tests/unit', 'bun test indexer', 'bun test scripts', 'bun test settler'],
  ],
  ['tests/fixtures/web/example.ts', ['bun run typecheck']],
  [
    'client/idl/example.json',
    [
      'bun scripts/emit-clients.ts --check',
      'bun test tests/unit',
      'bun test indexer',
      'bun test scripts',
      'bun test settler',
    ],
  ],
  [
    'bun.lock',
    [
      'bun install --frozen-lockfile --ignore-scripts',
      'bun run typecheck',
      'bun scripts/emit-clients.ts --check',
      'bun test tests/unit',
      'bun test indexer',
      'bun test scripts',
      'bun test settler',
    ],
  ],
  [
    'package.json',
    [
      'bun install --frozen-lockfile --ignore-scripts',
      'bun run typecheck',
      'bun scripts/emit-clients.ts --check',
      'bun test tests/unit',
      'bun test indexer',
      'bun test scripts',
      'bun test settler',
    ],
  ],
  ['Cargo.lock', ['cargo test --workspace --locked']],
  ['lefthook.yml', ['lefthook validate', 'bun test scripts/check-push.test.ts']],
  ['.github/workflows/check.yml', ['lefthook validate', 'bun test scripts/check-push.test.ts']],
] as const)('%s lists the local checks', (path, expected) => {
  const before = git('rev-parse', 'HEAD');
  const after = commit(path);
  expect(planned(before, after)).toEqual([...expected]);
  expect(hook(update(after, before)).checks).toEqual([...expected]);
});

test('first push without an upstream uses the common ancestor of main', () => {
  git('switch', '-qc', 'docs', main);
  const tip = commit('docs/first.md');
  expect(planned()).toEqual(['No push checks.']);
  expect(hook(update(tip, zero)).checks).toEqual(['No push checks.']);
});

test('force push includes removed files and combines several ref updates', () => {
  const old = commit('tests/unit/removed.ts');
  git('switch', '-qc', 'replacement', main);
  const replacement = commit('docs/replacement.md');
  const rust = commit('programs/gacha/added.rs');
  expect(hook(update(replacement, old) + update(rust, replacement, 'rust')).checks).toEqual([
    'bun test tests/unit',
    'cargo test --workspace --locked',
  ]);
});

test('deleting a ref does not check a tree', () => {
  expect(hook(update(zero, main)).checks).toEqual(['No push checks.']);
});

test('refuses to run checks against a different working tree', () => {
  const before = git('rev-parse', 'HEAD');
  const target = commit('indexer/pushed.ts');
  commit('indexer/checked-out.ts');
  const result = Bun.spawnSync([process.execPath, script, '--hook'], {
    cwd,
    env,
    stdin: Buffer.from(update(target, before)),
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('checkout matching the pushed tree');
});

test('an unknown path, missing remote tip or malformed update cannot skip checks', () => {
  const tip = commit('new-directory/input');
  for (const input of [update(tip, main), update(tip, 'a'.repeat(40)), 'incomplete update\n']) {
    const result = hook(input);
    expect(result.warning).toContain('Using all local push checks');
    expect(result.checks).toContain('bun test tests/unit');
    expect(result.checks).toContain('cargo test --workspace --locked');
  }
  git('update-ref', '-d', 'refs/remotes/origin/main');
  expect(hook(update(tip, zero)).warning).toContain('Using all local push checks');
});
