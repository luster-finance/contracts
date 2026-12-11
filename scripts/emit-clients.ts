import { readFile, writeFile } from 'node:fs/promises';
import ts from 'typescript';

const check = process.argv.includes('--check');
async function emit(path: string, generated: string) {
  if (check) {
    if (generated !== (await readFile(path, 'utf8')))
      throw new Error(`Regenerate ${path} with bun run generate:clients`);
  } else {
    await writeFile(path, generated);
  }
}

// Web vendors the SDK and IDL. Keep the previous SDK path as a re-export during the migration.
for (const name of ['payments', 'gacha', 'inventory-draw']) {
  const source = await readFile(`client/${name}.mts`, 'utf8');
  const path = `client/${name}.mjs`;
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const generated = `// Generated from ${name}.mts by bun run generate:clients.\n${outputText}`;
  await emit(path, generated);
}

const idl = await readFile('client/idl/gacha.json', 'utf8');
await emit('client/idl/inventory_draw.json', idl.replace('"name": "gacha"', '"name": "inventory_draw"'));

const gachaType = await readFile('client/types/gacha.ts', 'utf8');
const previousType = gachaType
  .replace('export type Gacha = {', 'export type InventoryDraw = {')
  .replace('"name": "gacha"', '"name": "inventoryDraw"');
await emit(
  'client/types/inventory_draw.ts',
  `// Generated from gacha.ts by bun run generate:clients.\n${previousType}`,
);
