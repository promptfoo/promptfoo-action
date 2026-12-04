import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { expect, test, vi } from 'vitest';
import { changedFilesBetween } from '../src/utils/git';

test('compares push revisions and a configured base against HEAD', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'promptfoo-action-git-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (message: string) =>
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      message,
    );

  try {
    git('init', '-q');
    writeFileSync(join(dir, 'café.txt'), 'first');
    git('add', 'café.txt');
    commit('Initial prompt');
    const before = git('rev-parse', 'HEAD');

    writeFileSync(join(dir, 'café.txt'), 'second');
    git('add', 'café.txt');
    commit('Update prompt');
    const after = git('rev-parse', 'HEAD');

    const client = simpleGit(dir);
    expect(await changedFilesBetween(client, before, after)).toEqual([
      { filename: 'café.txt' },
    ]);
    expect(await changedFilesBetween(client, 'HEAD^', 'HEAD')).toEqual([
      { filename: 'café.txt' },
    ]);

    git('mv', 'café.txt', 'renamed.txt');
    commit('Rename prompt');
    expect(await changedFilesBetween(client, after, 'HEAD')).toEqual([
      {
        filename: 'renamed.txt',
        previous_filename: 'café.txt',
        status: 'renamed',
      },
    ]);

    git('rm', 'renamed.txt');
    commit('Delete prompt');
    expect(await changedFilesBetween(client, 'HEAD^', 'HEAD')).toEqual([
      { filename: 'renamed.txt', status: 'removed' },
    ]);
    expect(await changedFilesBetween(client, 'HEAD', 'HEAD')).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reads a copy without reporting the old path as removed', async () => {
  const client = simpleGit();
  vi.spyOn(client, 'diff').mockResolvedValue(
    'C100\0original.txt\0copy.txt\0M100\0modified.txt\0',
  );
  expect(await changedFilesBetween(client, 'main', 'HEAD')).toEqual([
    { filename: 'copy.txt' },
    { filename: 'modified.txt' },
  ]);
});

test.each(['M\0truncated.txt', 'invalid\0file.txt\0', 'R100\0source.txt\0'])(
  'rejects malformed Git diff data',
  async (output) => {
    const client = simpleGit();
    vi.spyOn(client, 'diff').mockResolvedValue(output);
    await expect(changedFilesBetween(client, 'main', 'HEAD')).rejects.toThrow(
      /Git diff returned/,
    );
  },
);
