import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { expect, test } from 'vitest';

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

    for (const [base, head] of [
      [before, after],
      ['HEAD^', 'HEAD'],
    ]) {
      const changed = await simpleGit(dir).diff([
        '--name-only',
        '-z',
        base,
        head,
        '--',
      ]);
      expect(changed.split('\0').filter(Boolean)).toEqual(['café.txt']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
