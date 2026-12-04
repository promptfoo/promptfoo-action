import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { extractFileDependencies } from '../../src/utils/config';

vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
  readFileSync: () =>
    'providers:\n  - file://direct.txt\n  - file://providers/{alpha,beta}/entry.js\n',
}));

it('tracks the common directory of a brace-only file reference', () => {
  expect(extractFileDependencies(path.resolve('promptfooconfig.yaml'))).toEqual(
    ['direct.txt', 'providers/'],
  );
});
