import * as core from '@actions/core';
import * as fs from 'fs';
import * as glob from 'glob/raw';
import { CORE_SCHEMA, load as loadYaml, mergeTag } from 'js-yaml';
import * as path from 'path';
import { isDirectory } from './fs';

type Provider = string | { id?: string; [key: string]: unknown };
type Prompt = string | { file?: string; raw?: string; id?: string };
interface TestConfig {
  path?: string;
  vars?: Record<string, unknown>;
  assert?: Array<{ type?: string; value?: unknown }>;
}

export interface PromptfooConfig {
  basePath?: string;
  providers?: string | Provider[];
  targets?: string | Provider[];
  prompts?: string | Prompt[] | Record<string, string>;
  tests?: string | TestConfig | Array<string | TestConfig>;
  defaultTest?: string | TestConfig;
  extensions?: string[];
}

function asArray<T>(value: T | T[]): T[] {
  return Array.isArray(value) ? value : [value];
}

function stripScriptSelector(reference: string): string {
  return reference.replace(/(\.(?:py|rb|go|[cm]?[jt]s)):[^/\\:]*$/, '$1');
}

function isPromptPath(reference: string): boolean {
  return (
    reference.startsWith('file://') ||
    (!reference.includes('://') &&
      !reference.startsWith('exec:') &&
      !reference.includes('\n') &&
      /\.(?:[cm]?[jt]s|bash|bat|cmd|csv|exe|go|j2|jsonl?|md|njk|pl|ps1|py|rb|sh|txt|ya?ml|\{[\w,]+\})$/i.test(
        reference,
      ))
  );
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

/**
 * Extracts file dependencies from a promptfoo configuration file.
 * This includes custom provider files, prompt files, test data files, etc.
 */
export function extractFileDependencies(configPath: string): string[] {
  const dependencies = new Set<string>();
  const configDir = path.dirname(configPath);
  const cwd = process.cwd();
  const dependencyRoot = isPathInside(cwd, configDir) ? cwd : configDir;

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

    const baseDir = path.resolve(configDir, config.basePath ?? '.');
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

        const absolutePath = path.resolve(baseDir, filePath);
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

    // Bare paths and file:// references share the same glob and directory rules.
    const addFileReference = (reference: string): void => {
      const filePath = reference.replace(/^file:\/\//, '');
      const absolutePath = resolveConfigDependency(
        filePath,
        'config file dependency',
      );
      if (!absolutePath) {
        return;
      }

      // Check if the path contains glob patterns
      if (glob.hasMagic(filePath, { magicalBraces: true })) {
        // It's a glob pattern, expand it
        const matches = glob.sync(absolutePath, { nodir: true });
        for (const match of matches) {
          const absoluteMatch = path.resolve(match);
          if (isPathInside(dependencyRoot, absoluteMatch)) {
            dependencies.add(absoluteMatch);
          } else {
            core.warning(
              `Ignoring unsafe config dependency match "${match}": config file dependency glob match must stay within the repository workspace`,
            );
          }
        }

        // Also add the base directory for watching
        // Extract the non-glob part of the path
        const pathParts = filePath.split('/');
        const prefix: string[] = [];
        for (const part of pathParts) {
          if (glob.hasMagic(part, { magicalBraces: true })) {
            break;
          }
          prefix.push(part);
        }
        const basePath = prefix.join('/');
        if (basePath) {
          const directory = resolveConfigDependency(basePath, 'glob directory');
          if (directory) dependencies.add(directory);
        }
      } else if (isDirectory(absolutePath)) {
        // It's a directory, preserve trailing slash if it was there
        const directoryPath = reference.endsWith('/')
          ? `${absolutePath.replace(/[\\/]+$/, '')}${path.sep}`
          : absolutePath;
        dependencies.add(directoryPath);
      } else {
        // It's a regular file path
        dependencies.add(absolutePath);
      }
    };

    for (const provider of asArray(config.providers ?? config.targets ?? [])) {
      // A single-key provider map loads the key, even if its options specify an id.
      let reference = typeof provider === 'string' ? provider : provider?.id;
      if (!reference && provider) {
        const keys = Object.keys(provider);
        if (keys.length === 1) reference = keys[0];
      }
      if (typeof reference === 'string' && reference.startsWith('file://')) {
        addFileReference(reference.replace(/(\.py):[^/\\:]*$/, '$1'));
      }
    }

    // Legacy prompt maps use paths as keys and display labels as values.
    const prompts =
      typeof config.prompts === 'string' || Array.isArray(config.prompts)
        ? asArray(config.prompts)
        : Object.keys(config.prompts ?? {});
    for (const prompt of prompts) {
      if (typeof prompt === 'object' && typeof prompt?.file === 'string') {
        const absolutePath = resolveConfigDependency(
          prompt.file,
          'prompt file dependency',
        );
        if (absolutePath) dependencies.add(absolutePath);
        continue;
      }
      const reference =
        typeof prompt === 'string' ? prompt : (prompt?.raw ?? prompt?.id);
      if (typeof reference === 'string') {
        const filePath = stripScriptSelector(reference);
        if (isPromptPath(filePath)) addFileReference(filePath);
      }
    }

    if (Array.isArray(config.extensions)) {
      for (const extension of config.extensions) {
        if (typeof extension === 'string' && extension.startsWith('file://')) {
          const filePath = stripScriptSelector(
            extension.slice('file://'.length),
          );
          const absolutePath = resolveConfigDependency(
            filePath,
            'extension file dependency',
          );
          if (absolutePath) dependencies.add(absolutePath);
        }
      }
    }

    // Extract test variable files
    const extractVarFiles = (vars?: { [key: string]: unknown }): void => {
      if (!vars) return;
      for (const value of Object.values(vars)) {
        if (typeof value === 'string' && value.startsWith('file://')) {
          addFileReference(value);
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
          addFileReference(assert.value);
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

    if (typeof config.defaultTest === 'string') {
      if (config.defaultTest.startsWith('file://')) {
        addFileReference(config.defaultTest);
      }
    } else if (config.defaultTest) {
      extractVarFiles(config.defaultTest.vars);
      extractAssertFiles(config.defaultTest.assert);
    }

    for (const test of asArray(config.tests ?? [])) {
      const source = typeof test === 'string' ? test : test?.path;
      if (typeof source === 'string') {
        if (source.startsWith('file://') || !source.includes('://')) {
          const filePath = stripScriptSelector(source).replace(
            /(\.xlsx?)#[^#/\\]*$/i,
            '$1',
          );
          addFileReference(filePath);
        }
      } else if (typeof test === 'object' && test) {
        extractVarFiles(test.vars);
        extractAssertFiles(test.assert);
      }
    }

    // Convert absolute paths back to relative paths from working directory
    return Array.from(dependencies).map((dep) => {
      const relativePath = path.relative(cwd, dep);
      const repositoryPath = relativePath.split(path.sep).join('/');
      // Preserve trailing slash for directories
      if (/[\\/]$/.test(dep) && !repositoryPath.endsWith('/')) {
        return `${repositoryPath}/`;
      }
      return repositoryPath;
    });
  } catch (error) {
    core.warning(
      `Failed to extract dependencies from config: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}
