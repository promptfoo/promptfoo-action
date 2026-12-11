import * as core from '@actions/core';
import * as fs from 'fs';
import * as glob from 'glob/raw';
import { CORE_SCHEMA, load as loadYaml, mergeTag } from 'js-yaml';
import * as path from 'path';

type PromptEntry = string | { file?: string; raw?: string; id?: string };

export interface PromptfooConfig {
  providers?: Array<string | { id?: string; [key: string]: unknown }>;
  prompts?: string | PromptEntry[] | Record<string, string>;
  tests?: Array<{
    vars?: { [key: string]: string | { file?: string } };
    assert?: Array<{ type?: string; value?: string | { file?: string } }>;
    [key: string]: unknown;
  }>;
  defaultTest?: {
    vars?: { [key: string]: string | { file?: string } };
    assert?: Array<{ type?: string; value?: string | { file?: string } }>;
  };
}

function isPathInside(baseDir: string, targetPath: string): boolean {
  const relativePath = path.relative(baseDir, targetPath);
  return (
    relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath))
  );
}

function getPromptFilePath(prompt: string): string | undefined {
  const filePath = prompt.replace(
    /(\.(?:py|rb|go|[cm]?[jt]s)):[^/\\:]+$/i,
    '$1',
  );
  if (filePath.startsWith('file://')) {
    return filePath.slice('file://'.length);
  }
  if (
    !filePath.includes('\n') &&
    !filePath.includes('://') &&
    /\.(?:[cm]?[jt]s|bash|bat|cmd|csv|exe|j2|jsonl?|md|njk|pl|ps1|py|rb|sh|txt|ya?ml|\{[\w,]+\})$/i.test(
      filePath,
    )
  ) {
    return filePath;
  }
}

/**
 * Extracts file dependencies from a promptfoo configuration file.
 * This includes custom provider files, prompt files, test data files, etc.
 * Returns undefined if the config cannot be inspected without running Promptfoo.
 */
export function extractFileDependencies(
  configPath: string,
  changedFiles?: string[],
): string[] | undefined {
  const dependencies = new Set<string>();
  const configDir = path.dirname(configPath);
  const cwd = process.cwd();
  const dependencyRoot = isPathInside(cwd, configDir) ? cwd : configDir;

  if (/\.[cm]?[jt]s$/i.test(configPath)) {
    return undefined;
  }

  try {
    const configContent = fs.readFileSync(configPath, 'utf8');
    if (!configContent.trim()) {
      core.debug('Config file is empty or invalid');
      return [];
    }

    const config = loadYaml(configContent, {
      schema: CORE_SCHEMA.withTags(mergeTag),
    }) as PromptfooConfig;

    if (!config) {
      core.debug('Config file is empty or invalid');
      return [];
    }

    const resolveConfigDependency = (
      filePath: string,
      source: string,
    ): string | undefined => {
      try {
        if (!filePath) {
          throw new Error(`${source} is empty`);
        }
        if (filePath.includes('\0')) {
          throw new Error(`${source} contains an invalid null byte`);
        }

        const absolutePath = path.resolve(configDir, filePath);
        if (!isPathInside(dependencyRoot, absolutePath)) {
          throw new Error(
            `${source} must stay within the repository workspace`,
          );
        }

        return absolutePath;
      } catch (error) {
        core.warning(
          `Ignoring unsafe config dependency "${filePath}": ${String(
            error,
          ).replace(/^(?:[A-Za-z]+)?Error: /, '')}`,
        );
        return undefined;
      }
    };

    const globOptions = {
      magicalBraces: true,
      windowsPathsNoEscape: path.sep === '\\',
    };

    const processFilePath = (filePath: string): void => {
      if (
        globOptions.windowsPathsNoEscape &&
        /^\/[A-Za-z]:[\\/]/.test(filePath)
      ) {
        filePath = filePath.slice(1);
      }
      const absolutePath = resolveConfigDependency(
        filePath,
        'config file dependency',
      );
      if (!absolutePath) {
        return;
      }

      if (glob.hasMagic(filePath, globOptions)) {
        // The directory prefix covers all matches, including deleted files.
        const relativePattern = path.relative(dependencyRoot, absolutePath);
        // For a root filename glob, match the diff directly so unrelated
        // changes cannot invalidate the entire workspace.
        if (
          changedFiles &&
          dependencyRoot === cwd &&
          !relativePattern.includes(path.sep) &&
          !changedFiles.some((file) => path.matchesGlob(file, relativePattern))
        ) {
          return;
        }
        let basePath = dependencyRoot;
        for (const part of relativePattern.split(path.sep)) {
          if (glob.hasMagic(part, globOptions)) {
            break;
          }
          basePath = path.join(basePath, glob.unescape(part, globOptions));
        }
        if (isPathInside(dependencyRoot, basePath)) {
          dependencies.add(`${basePath}${path.sep}`);
        }
      } else {
        // Preserve an explicit directory marker even after the directory is removed.
        dependencies.add(
          filePath.endsWith('/') ? `${absolutePath}${path.sep}` : absolutePath,
        );
      }
    };

    const processFileUrl = (fileUrl: string): void => {
      processFilePath(fileUrl.slice('file://'.length));
    };

    // Extract provider files
    if (config.providers) {
      for (const provider of config.providers) {
        if (typeof provider === 'string' && provider.startsWith('file://')) {
          processFileUrl(provider);
        } else if (
          typeof provider === 'object' &&
          provider.id?.startsWith('file://')
        ) {
          processFileUrl(provider.id);
        }
      }
    }

    // Extract prompt files
    if (config.prompts) {
      const prompts =
        typeof config.prompts === 'string'
          ? [config.prompts]
          : Array.isArray(config.prompts)
            ? config.prompts
            : Object.keys(config.prompts);

      for (const prompt of prompts) {
        if (typeof prompt !== 'string' && typeof prompt?.file === 'string') {
          const absolutePath = resolveConfigDependency(
            prompt.file,
            'prompt file dependency',
          );
          if (absolutePath) {
            dependencies.add(absolutePath);
          }
          continue;
        }
        const reference =
          typeof prompt === 'string' ? prompt : (prompt?.raw ?? prompt?.id);
        if (typeof reference === 'string') {
          if (reference.startsWith('exec:')) {
            const command = reference.slice('exec:'.length).trim();
            const executable = command.match(/^(['"])(.*?)\1|^(\S+)/);
            if (!executable) {
              continue;
            }
            // Arguments can refer to files relative to the executable's runtime
            // directory. Let Promptfoo evaluate instead of guessing their paths.
            if (executable[0] !== command) {
              return undefined;
            }
            processFilePath(
              (executable[2] ?? executable[3]).replace(/^file:\/\//, ''),
            );
            continue;
          }
          const filePath = getPromptFilePath(reference);
          if (filePath !== undefined) {
            processFilePath(filePath);
          }
        }
      }
    }

    // Extract test variable files
    const extractVarFiles = (vars?: { [key: string]: unknown }): void => {
      if (!vars) return;
      for (const value of Object.values(vars)) {
        if (typeof value === 'string' && value.startsWith('file://')) {
          processFileUrl(value);
        } else if (
          typeof value === 'object' &&
          value !== null &&
          'file' in value &&
          typeof value.file === 'string'
        ) {
          const absolutePath = resolveConfigDependency(
            value.file,
            'test variable file dependency',
          );
          if (absolutePath) {
            dependencies.add(absolutePath);
          }
        }
      }
    };

    // Extract assert files
    const extractAssertFiles = (
      asserts?: Array<{ type?: string; value?: unknown }>,
    ): void => {
      if (!asserts) return;
      for (const assert of asserts) {
        if (
          typeof assert.value === 'string' &&
          assert.value.startsWith('file://')
        ) {
          processFileUrl(assert.value);
        } else if (
          typeof assert.value === 'object' &&
          assert.value !== null &&
          'file' in assert.value &&
          typeof assert.value.file === 'string'
        ) {
          const absolutePath = resolveConfigDependency(
            assert.value.file,
            'assertion file dependency',
          );
          if (absolutePath) {
            dependencies.add(absolutePath);
          }
        }
      }
    };

    // Process defaultTest
    if (config.defaultTest) {
      extractVarFiles(config.defaultTest.vars);
      extractAssertFiles(config.defaultTest.assert);
    }

    // Process tests
    if (config.tests) {
      for (const test of config.tests) {
        extractVarFiles(test.vars);
        extractAssertFiles(test.assert);
      }
    }

    // Convert absolute paths back to relative paths from working directory
    return Array.from(dependencies).map((dep) => {
      const relativePath = path.relative(cwd, dep);
      const repositoryPath = relativePath.split(path.sep).join('/');
      // Preserve trailing slash for directories
      if (dep.endsWith(path.sep)) {
        return `${repositoryPath || '.'}/`;
      }
      return repositoryPath;
    });
  } catch {
    core.warning(
      'Could not determine file dependencies from the Promptfoo config.',
    );
    return undefined;
  }
}
