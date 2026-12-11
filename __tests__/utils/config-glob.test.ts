import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { extractFileDependencies } from '../../src/utils/config';

vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
  readFileSync: vi.fn(),
}));

it('tracks the common directory of a brace-only file reference', () => {
  vi.mocked(fs.readFileSync).mockReturnValue(
    'providers:\n  - file://direct.txt\n  - file://providers/{alpha,beta}/entry.js\n',
  );
  expect(extractFileDependencies(path.resolve('promptfooconfig.yaml'))).toEqual(
    ['direct.txt', 'providers/'],
  );
});

it('matches root prompt globs against the diff, including deleted files', () => {
  vi.mocked(fs.readFileSync).mockReturnValue(
    "prompts:\n  '*.{txt,md}': label\n",
  );
  const config = path.resolve('promptfooconfig.yaml');
  expect(extractFileDependencies(config, ['deleted.txt'])).toEqual(['./']);
  expect(
    extractFileDependencies(config, ['docs/notes.md', 'other.js']),
  ).toEqual([]);
});
