const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { basename, delimiter, dirname, isAbsolute, join } = require('node:path');

// npm exec places the selected package's .bin directory on PATH first.
const packagePath = (process.env.PATH || '')
  .split(delimiter)
  .filter(
    (directory) => isAbsolute(directory) && basename(directory) === '.bin',
  )
  .map((directory) => join(dirname(directory), 'promptfoo', 'package.json'))
  .find((candidate) => existsSync(candidate));

if (!packagePath) {
  console.error('npm did not provide a Promptfoo package on PATH');
  process.exit(1);
}

const { bin } = JSON.parse(readFileSync(packagePath, 'utf8'));
const entry = typeof bin === 'string' ? bin : bin.promptfoo;
const [cwd, ...args] = process.argv.slice(2);
// Read the validated file settings only after npm resolved and installed the
// package. stdin keeps these values out of both npm's environment and argv.
Object.assign(process.env, JSON.parse(readFileSync(0, 'utf8')));
// Reuse the launcher's Node executable directly, without a shell or a
// second executable search in the evaluation directory.
const result = spawnSync(
  process.execPath,
  [join(dirname(packagePath), entry), ...args],
  { cwd, stdio: 'inherit' },
);

if (result.error) {
  console.error(result.error.message);
}
process.exitCode = result.status ?? 1;
