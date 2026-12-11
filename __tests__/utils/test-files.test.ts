import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { extractFileDependencies } from '../../src/utils/config';

it('tracks suite-relative references in named test files without executing or following arbitrary inputs', () => {
  const fixture = fs.mkdtempSync(path.join(process.cwd(), 'test-files-'));
  const checkout = path.join(fixture, 'repo');
  fs.mkdirSync(path.join(checkout, 'tests'), { recursive: true });
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(checkout);
  const put = (name: string, data: string) =>
    fs.writeFileSync(path.join(checkout, name), data);
  try {
    put(
      'config.yaml',
      `
defaultTest: file://default.json
tests:
  - tests/rows.yaml
  - tests/items.jsonl
  - tests/bad.yaml
  - tests/outside.yaml
  - tests/large.yaml
`,
    );
    put('default.json', '{"assert":[{"value":"file://validator.js"}]}');
    put('tests/rows.yaml', '- vars: {input: file://value.txt}');
    put('tests/items.jsonl', '{"vars":{"item":"file://item.txt"}}\n');
    put('tests/bad.yaml', '[');
    put('../outside.yaml', 'vars: {input: file://private.txt}');
    fs.symlinkSync(
      path.join(fixture, 'outside.yaml'),
      path.join(checkout, 'tests/outside.yaml'),
    );
    put('tests/large.yaml', 'vars: {input: file://unread.txt}\n');
    fs.truncateSync(path.join(checkout, 'tests/large.yaml'), 4 * 1024 * 1024);
    expect(
      extractFileDependencies(path.join(checkout, 'config.yaml')).sort(),
    ).toEqual([
      'default.json',
      'item.txt',
      'tests/bad.yaml',
      'tests/items.jsonl',
      'tests/large.yaml',
      'tests/outside.yaml',
      'tests/rows.yaml',
      'validator.js',
      'value.txt',
    ]);
  } finally {
    cwd.mockRestore();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
