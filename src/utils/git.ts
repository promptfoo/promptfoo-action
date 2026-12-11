import type { SimpleGit } from 'simple-git';

export async function changedPathsBetween(
  git: SimpleGit,
  base: string,
  head: string,
): Promise<string[]> {
  const paths = await git.diff([
    '--name-only',
    '--no-renames',
    '-z',
    base,
    head,
    '--',
  ]);
  return paths.split('\0').filter(Boolean);
}
