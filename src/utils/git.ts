import type { SimpleGit } from 'simple-git';

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
  status?: string;
}

export async function changedFilesBetween(
  git: SimpleGit,
  base: string,
  head: string,
): Promise<ChangedFile[]> {
  const diff = await git.diff([
    '--name-status',
    '-z',
    '--find-renames',
    base,
    head,
    '--',
  ]);
  if (!diff) {
    return [];
  }

  const fields = diff.split('\0');
  if (fields.pop() !== '') {
    throw new Error('Git diff returned an incomplete file list');
  }
  const files: ChangedFile[] = [];
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++];
    const firstPath = fields[index++];
    if (!firstPath || !/^(?:[ADMTUXB]|[MRC]\d{1,3})$/.test(status)) {
      throw new Error('Git diff returned an invalid file transition');
    }
    if (status.startsWith('R') || status.startsWith('C')) {
      const filename = fields[index++];
      if (!filename) {
        throw new Error('Git diff returned an incomplete file transition');
      }
      files.push(
        status.startsWith('R')
          ? { filename, previous_filename: firstPath, status: 'renamed' }
          : { filename },
      );
    } else {
      files.push(
        status === 'D'
          ? { filename: firstPath, status: 'removed' }
          : { filename: firstPath },
      );
    }
  }
  return files;
}
