import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';

const retired =
  /legacy|旧版|(?:^|[^a-z\d])v\d+(?=$|[^a-z\d])|(?:draw|inventory|gacha|luster|pool|edition|demo|coin)v\d+|\bv\d+(?:draw|inventory|gacha|serial|pool)|\bLUSQUOT\d\b/i;
// These identifiers belong to Agave, ORAO, GitHub Actions, LiteLLM and the Solana RPC format.
const external =
  /\bsolana-v\d+\b|\b(?:request|fulfill)_v2\b|--arch v3\b|\bv\d+\.\d+(?:\.\d+)?\b|(?:actions\/(?:checkout|setup-node)|oven-sh\/setup-bun|extractions\/setup-just|pullfrog\/pullfrog)@v\d+\b|https:\/\/litellm\.example\.com\/v1\b/g;
const paths = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
let failed = false;
for (const path of paths) {
  if (path === 'scripts/check-names.ts') continue;
  const contents = lstatSync(path).isFile() ? readFileSync(path, 'utf8') : '';
  const lines = contents.includes('\0') || path.endsWith('.lock') ? [] : contents.split('\n');
  for (const [i, line] of [path, ...lines].entries()) {
    const rpcFormat = path.startsWith('indexer/fixtures/') && line.trim() === '"version": "legacy"';
    if (!rpcFormat && retired.test(i === 0 ? line : line.replace(external, ''))) {
      console.error(`${path}:${i}: retired product name`);
      failed = true;
    }
  }
}
if (failed) process.exitCode = 1;
