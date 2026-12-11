import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';

test('runs the npm-selected CLI in the evaluation directory with its original arguments', () => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'promptfoo-launcher-'));
  const trustedDirectory = path.join(fixture, 'action');
  const evaluationDirectory = path.join(fixture, 'evaluation with spaces');
  const binDirectory = path.join(trustedDirectory, 'node_modules', '.bin');
  const packageDirectory = path.join(binDirectory, '..', 'promptfoo');
  try {
    mkdirSync(binDirectory, { recursive: true });
    mkdirSync(packageDirectory);
    mkdirSync(evaluationDirectory);
    writeFileSync(
      path.join(packageDirectory, 'package.json'),
      JSON.stringify({ bin: { promptfoo: 'cli.cjs' } }),
    );
    writeFileSync(
      path.join(packageDirectory, 'cli.cjs'),
      `require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
process.exitCode = process.env.APP_VAR === 'validated' ? 100 : 1;`,
    );

    const args = ['eval', '-c', 'config with spaces.yaml', '--no-share'];
    const result = spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, '..', 'run-promptfoo.cjs'),
        evaluationDirectory,
        ...args,
      ],
      {
        cwd: trustedDirectory,
        input: JSON.stringify({ APP_VAR: 'validated' }),
        env: { PATH: binDirectory },
        encoding: 'utf8',
      },
    );

    expect(result.status, result.stderr).toBe(100);
    expect(
      readFileSync(path.join(evaluationDirectory, 'args.json'), 'utf8'),
    ).toBe(JSON.stringify(args));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
