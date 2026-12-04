import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { expect, test } from 'vitest';
import { changedPathsBetween } from '../src/utils/git';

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
    expect(await changedPathsBetween(client, before, after)).toEqual([
      'café.txt',
    ]);
    expect(await changedPathsBetween(client, 'HEAD^', 'HEAD')).toEqual([
      'café.txt',
    ]);

    git('mv', 'café.txt', 'renamed.txt');
    commit('Rename prompt');
    expect(await changedPathsBetween(client, after, 'HEAD')).toEqual([
      'café.txt',
      'renamed.txt',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
