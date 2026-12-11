import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { extractFileDependencies } from '../../src/utils/config';

let root: string;
let checkout: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(process.cwd(), 'fixture-'));
  checkout = path.join(root, 'checkout');
  fs.mkdirSync(path.join(checkout, 'cases'), { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(checkout);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function dependencies(config: string) {
  const configFile = path.join(checkout, 'config.yaml');
  fs.writeFileSync(configFile, config);
  return extractFileDependencies(configFile).sort();
}

it('resolves mapped vars and assertions from the suite and vars files from the YAML row', () => {
  fs.writeFileSync(
    path.join(checkout, 'cases/tests.yaml'),
    `- vars: {input: file://shared/input.txt}
  assert:
    - type: javascript
      value: file://checks.js:validate
- vars: [data.yaml, "file://../more/*.yaml"]
`,
  );
  expect(dependencies('tests: cases/tests.yaml')).toEqual([
    'cases/data.yaml',
    'cases/tests.yaml',
    'checks.js',
    'more/',
    'shared/input.txt',
  ]);
});

it('uses the suite directory for a standalone JSON test source, the row directory for a list', () => {
  fs.writeFileSync(
    path.join(checkout, 'cases/tests.json'),
    '[{"vars": "data.yaml"}]',
  );
  expect(dependencies('tests: cases/tests.json')).toEqual([
    'cases/tests.json',
    'data.yaml',
  ]);
  expect(dependencies('tests: [cases/tests.json]')).toEqual([
    'cases/data.yaml',
    'cases/tests.json',
  ]);
});

it('tracks default test and JSONL data without expanding nested globs', () => {
  fs.writeFileSync(
    path.join(checkout, 'cases/default.yaml'),
    'vars: { input: file://default.txt }',
  );
  fs.writeFileSync(
    path.join(checkout, 'cases/tests.jsonl'),
    '{"vars":{"input":"file://data/{1..99999999}.txt"}}\n\n{}\n',
  );
  expect(
    dependencies(
      'defaultTest: file://cases/default.yaml\ntests: cases/tests.jsonl',
    ),
  ).toEqual([
    'cases/default.yaml',
    'cases/tests.jsonl',
    'data/',
    'default.txt',
  ]);
});

it('does not inspect escaping symlinks or non-regular test files', () => {
  const outside = path.join(root, 'outside.yaml');
  fs.writeFileSync(outside, 'vars: { data: file://outside-data.txt }');
  fs.symlinkSync(outside, path.join(checkout, 'cases/link.yaml'));
  fs.mkdirSync(path.join(checkout, 'cases/directory.yaml'));
  expect(
    dependencies('tests: [cases/link.yaml, cases/directory.yaml]'),
  ).toEqual(['./', 'cases/directory.yaml', 'cases/link.yaml']);
});

it('runs conservatively if a declared test file is malformed or too large', () => {
  fs.writeFileSync(path.join(checkout, 'broken.yaml'), 'vars: [');
  fs.writeFileSync(path.join(checkout, 'large.json'), '{}');
  fs.truncateSync(path.join(checkout, 'large.json'), 8 * 1024 * 1024);
  expect(dependencies('tests: [broken.yaml, large.json]')).toEqual([
    './',
    'broken.yaml',
    'large.json',
  ]);
});
