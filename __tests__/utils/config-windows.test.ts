import * as fs from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { extractFileDependencies } from '../../src/utils/config';

vi.mock('path', async (importOriginal) => {
  const { win32 } = await importOriginal<typeof import('path')>();
  return win32;
});

vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
  readFileSync: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

it('tracks native drive-letter prompt URLs from a nested config directory', () => {
  vi.spyOn(process, 'cwd').mockReturnValue('C:\\repository');
  vi.mocked(fs.readFileSync).mockReturnValue(`
prompts:
  'file:///C:/repository/prompts/mapped.txt': mapped
  'file:///C:/repository/templates/*.txt': templates
`);

  expect(
    extractFileDependencies('C:\\repository\\evals\\promptfooconfig.yaml'),
  ).toEqual(['prompts/mapped.txt', 'templates/']);
});
