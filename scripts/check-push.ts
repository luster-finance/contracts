import process from 'node:process';

const checks = {
  install: 'bun install --frozen-lockfile --ignore-scripts',
  hookConfig: 'lefthook validate',
  hookTests: 'bun test scripts/check-push.test.ts',
  types: 'bun run typecheck',
  generated: 'bun scripts/emit-clients.ts --check',
  sdk: 'bun test tests/unit',
  indexer: 'bun test indexer',
  scripts: 'bun test scripts',
  settler: 'bun test settler',
  rust: 'cargo test --workspace --locked',
  // rustup reads the pinned toolchain from the working directory, not from --manifest-path.
  integration: 'cd tests/integration && cargo fmt --check',
};

type Check = keyof typeof checks;
const allChecks = Object.keys(checks) as Check[];
const tsTests: Check[] = ['sdk', 'indexer', 'scripts', 'settler'];
const main = 'refs/remotes/origin/main';
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const zero = /^0+$/;

function checksForPath(path: string): Check[] | undefined {
  if (path === 'docs/TECHNOLOGY.md') return ['scripts'];
  if (path.endsWith('.md') || path.startsWith('docs/')) return [];
  if (
    path.startsWith('.github/') ||
    ['lefthook.yml', 'justfile', 'scripts/check-push.ts', 'scripts/check-push.test.ts'].includes(path)
  ) {
    return ['hookConfig', 'hookTests'];
  }
  if (['package.json', 'bun.lock'].includes(path)) return ['install', 'types', 'generated', ...tsTests];
  if (['tsconfig.json', '.node-version', '.oxfmtrc.json'].includes(path)) {
    return ['types', 'generated', ...tsTests];
  }
  // scripts/set-gacha-program.test.ts reads both files.
  if (['Anchor.toml', 'programs/gacha/src/lib.rs'].includes(path)) return ['scripts', 'rust'];
  if (path.startsWith('programs/') || ['Cargo.toml', 'Cargo.lock'].includes(path)) return ['rust'];
  if (path.startsWith('tests/integration/')) return ['integration'];
  // programs/gacha includes this file in its tests.
  if (path === 'tests/fixtures/ecvrf-invalid-points.rs') return ['rust'];
  // These workspaces have no quick local check.
  if (/^tests\/fixtures\/(gacha-cpi|ecvrf-probe)\/.*\.(rs|toml|lock)$/.test(path)) return [];
  if (path.startsWith('tests/fixtures/web/')) return ['types'];
  if (/^tests\/fixtures\/.*\.json$/.test(path)) return tsTests;
  if (path.startsWith('client/')) return ['generated', ...tsTests];
  if (path === 'scripts/emit-clients.ts') return ['generated', 'scripts', 'settler'];
  if (path.startsWith('scripts/') || path.startsWith('settler/')) return ['scripts', 'settler'];
  if (path.startsWith('indexer/')) return ['sdk', 'indexer'];
  if (path.startsWith('tests/unit/')) return ['sdk'];
  if (path.startsWith('tests/e2e/')) return ['types'];
}

function git(...args: string[]): string | undefined {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (result.success) return result.stdout.toString();
}

function commit(ref: string): string | undefined {
  return git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)?.trim();
}

type Update = { local: string; remote?: string };

function checksForUpdate(update: Update): Check[] | undefined {
  const local = commit(update.local);
  if (!local) return;
  const base = update.remote ? commit(update.remote) : git('merge-base', main, local)?.trim();
  if (!base) return;
  const paths = git('diff', '--name-only', '-z', '--no-renames', base, local, '--');
  if (paths === undefined) return;
  const selected = new Set<Check>();
  for (const path of paths.split('\0').filter(Boolean)) {
    const matched = checksForPath(path);
    if (!matched) return;
    for (const check of matched) selected.add(check);
  }
  return [...selected];
}

const args = Bun.argv.slice(2);
const list = args.includes('--list');
const hook = args.includes('--hook');
const refs = args.filter((arg) => arg !== '--list' && arg !== '--hook');
if (refs.length > 2 || (hook && refs.length > 0) || refs.some((ref) => ref.startsWith('-'))) {
  console.error('Usage: bun scripts/check-push.ts [--list] [<base> [<tip>]]');
  process.exit(1);
}

const updates: Update[] = [];
let malformed = false;
if (hook) {
  for (const line of (await Bun.stdin.text()).trim().split('\n').filter(Boolean)) {
    const [localRef, local, remoteRef, remote, extra] = line.split(' ');
    if (!localRef || !remoteRef || !oid.test(local) || !oid.test(remote) || extra !== undefined) {
      malformed = true;
      continue;
    }
    if (!zero.test(local)) updates.push({ local, remote: zero.test(remote) ? undefined : remote });
  }
} else {
  const remote = refs[0] ?? commit('@{push}');
  updates.push({ local: refs[1] ?? 'HEAD', remote });
}

const selected = new Set<Check>();
const targets = new Set<string>();
for (const update of updates) {
  const matched = checksForUpdate(update);
  if (!matched) console.error('Using all local push checks because a ref or path could not be classified.');
  for (const check of matched ?? allChecks) selected.add(check);
  if (!matched || matched.length > 0) targets.add(update.local);
}
if (malformed) {
  console.error('Using all local push checks because Git supplied an invalid ref update.');
  for (const check of allChecks) selected.add(check);
}
if (selected.has('scripts')) selected.delete('hookTests');
const plan = allChecks.filter((check) => selected.has(check));

if (plan.length === 0) console.log('No push checks.');
for (const check of plan) console.log(checks[check]);
if (!list) {
  if (malformed) process.exit(1);
  for (const target of targets) {
    const tip = commit(target);
    if (!tip || git('diff', '--quiet', '--no-ext-diff', tip, '--') === undefined) {
      console.error(
        'Push checks require a checkout matching the pushed tree. Push checked-out refs separately.',
      );
      process.exit(1);
    }
  }
  for (const check of plan) {
    const result = Bun.spawnSync(['sh', '-c', checks[check]], { stdout: 'inherit', stderr: 'inherit' });
    if (!result.success) process.exit(result.exitCode ?? 1);
  }
}
