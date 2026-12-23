import { expect, test } from 'bun:test';

const overflow =
  'Error: Function close overflows the maximum allowed frame space by accessing an offset 64 bytes greater than the maximum of 4096.';

function build(script: string, text = '') {
  const run = Bun.spawnSync(['bash', 'scripts/build-sbf.sh', 'bash', '-c', script, 'build', text]);
  return { code: run.exitCode, output: run.stdout.toString() };
}

test('a build that reports a stack frame over the limit fails although the compiler succeeds', () => {
  for (const stream of [1, 2]) {
    const { code, output } = build(`echo "$1" >&${stream}; echo Finished`, overflow);
    expect(code).toBe(1);
    expect(output).toContain(overflow);
    expect(output).toContain('Finished');
  }
});

test('a clean build succeeds and a failed build keeps its exit code', () => {
  expect(build('echo Finished')).toEqual({ code: 0, output: 'Finished\n' });
  expect(build('exit 7').code).toBe(7);
});
