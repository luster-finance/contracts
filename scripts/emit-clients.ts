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

for (const name of ['payments', 'gacha']) {
  const source = await readFile(`client/${name}.mts`, 'utf8');
  const path = `client/${name}.mjs`;
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const generated = `// Generated from ${name}.mts by bun run generate:clients.\n${outputText}`;
  await emit(path, generated);
}
