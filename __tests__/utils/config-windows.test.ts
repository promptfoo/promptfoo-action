import * as core from '@actions/core';
import * as fs from 'fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { extractFileDependencies } from '../../src/utils/config';

// Exercise Windows resolution even when the test runner is on POSIX.
vi.mock('path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('path')>()).win32,
}));
vi.mock('fs', () => ({
  readFileSync: vi.fn(),
  statSync: () => ({ isDirectory: () => false }),
}));
vi.mock('glob/raw', () => ({ hasMagic: () => false }));

const originalPlatform = process.platform;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  vi.spyOn(process, 'cwd').mockReturnValue('C:\\repository');
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', { value: originalPlatform });
});

it.each([
  [
    'file:///C:/repository/providers/provider.py:custom_call',
    'providers/provider.py',
  ],
  ['file://C:/repository/providers/provider.py', 'providers/provider.py'],
  ['file://providers/provider.py:custom_call', 'evals/providers/provider.py'],
  [
    'file://providers/provider.js:callApi',
    'evals/providers/provider.js:callApi',
  ],
])('resolves Windows provider %s', (provider, expected) => {
  vi.mocked(fs.readFileSync).mockReturnValue(
    JSON.stringify({ providers: [{ id: provider }] }),
  );

  expect(
    extractFileDependencies('C:\\repository\\evals\\promptfooconfig.yaml'),
  ).toEqual([expected]);
});

it.each([
  'file:///D:/repository/provider.py:custom_call',
  'file:///C:/repository-other/provider.py:custom_call',
  'file://../../provider.py:custom_call',
  'file:////server/share/provider.py:custom_call',
])('rejects Windows provider outside the workspace: %s', (provider) => {
  vi.mocked(fs.readFileSync).mockReturnValue(
    JSON.stringify({ providers: provider }),
  );

  expect(
    extractFileDependencies('C:\\repository\\evals\\promptfooconfig.yaml'),
  ).toEqual([]);
  expect(core.warning).toHaveBeenCalledWith(
    expect.stringContaining('must stay within the repository workspace'),
  );
});
