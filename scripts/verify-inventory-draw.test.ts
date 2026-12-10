import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('receipt verification explains the required manifest before connecting to a cluster', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'draw-proof-'));
  const command = [process.execPath, join(import.meta.dir, 'verify-inventory-draw.ts')];
  try {
    for (const [args, message] of [
      [[], 'Usage:'],
      [['missing.json', 'receipt'], 'Missing deployment manifest:'],
    ] as const) {
      const result = Bun.spawnSync([...command, ...args], { cwd });
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain(message);
    }
  } finally {
    rmSync(cwd, { recursive: true });
  }
});
