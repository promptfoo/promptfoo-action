import * as core from '@actions/core';
import * as fs from 'fs';
import * as glob from 'glob/raw';
import { CORE_SCHEMA, load as loadYaml, mergeTag } from 'js-yaml';
import * as path from 'path';
import { isDirectory } from './fs';

interface PromptfooTestConfig {
  path?: string;
  vars?: string | string[] | { [key: string]: string | { file?: string } };
  assert?: Array<{ type?: string; value?: string | { file?: string } }>;
  [key: string]: unknown;
}

export interface PromptfooConfig {
  providers?: Array<string | { id?: string; [key: string]: unknown }>;
  prompts?: Array<string | { file?: string; [key: string]: unknown }>;
  tests?: string | PromptfooTestConfig | Array<string | PromptfooTestConfig>;
  defaultTest?: string | PromptfooTestConfig;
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

    // Helper function to process file:// paths with glob support
    const processFileUrl = (fileUrl: string): void => {
      const filePath = fileUrl.replace('file://', '');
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
        let basePath = '';
        for (const part of pathParts) {
          if (glob.hasMagic(part, { magicalBraces: true })) {
            break;
          }
          basePath = basePath ? path.join(basePath, part) : part;
        }
        if (basePath) {
          dependencies.add(path.resolve(path.join(configDir, basePath)));
        }
      } else if (isDirectory(absolutePath)) {
        // It's a directory, preserve trailing slash if it was there
        const directoryPath = fileUrl.endsWith('/')
          ? `${absolutePath.replace(/[\\/]+$/, '')}${path.sep}`
          : absolutePath;
        dependencies.add(directoryPath);
      } else {
        // It's a regular file path
        dependencies.add(absolutePath);
      }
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
      for (const prompt of config.prompts) {
        if (typeof prompt === 'string' && prompt.startsWith('file://')) {
          processFileUrl(prompt);
        } else if (typeof prompt === 'object' && prompt.file) {
          const absolutePath = resolveConfigDependency(
            prompt.file,
            'prompt file dependency',
          );
          if (absolutePath) {
            dependencies.add(absolutePath);
          }
        }
      }
    }

    // Extract test variable files
    const extractVarFiles = (
      vars: PromptfooTestConfig['vars'],
      visit: (url: string) => void,
      varsBase: string,
    ): void => {
      if (!vars) return;
      if (typeof vars === 'string' || Array.isArray(vars)) {
        for (const source of Array.isArray(vars) ? vars : [vars]) {
          watchTestSource(source, varsBase);
        }
        return;
      }
      for (const value of Object.values(vars)) {
        if (typeof value === 'string' && value.startsWith('file://')) {
          visit(value);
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
      asserts: PromptfooTestConfig['assert'],
      visit: (url: string) => void,
    ): void => {
      if (!asserts) return;
      for (const assert of asserts) {
        if (
          typeof assert.value === 'string' &&
          assert.value.startsWith('file://')
        ) {
          visit(assert.value);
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

    const watchTestPath = (
      filePath: string,
      base: string,
    ): string | undefined => {
      if (/\{[{%#]/.test(filePath)) {
        dependencies.add(`${cwd}${path.sep}`);
        return;
      }

      // Test globs only need a watch directory for change detection. Keeping
      // the static prefix also covers deletions without enumerating matches.
      const globPath = filePath.replace(/\\/g, '/');
      // * and ? cover their extglob forms too. The other operators are
      // literal unless they open a group. Avoid expanding numeric braces.
      const magic = globPath.search(/[*?[{]|[+!@]\(/);
      const watchPath =
        magic === -1
          ? filePath
          : globPath.slice(0, globPath.lastIndexOf('/', magic) + 1) || '.';
      const absolutePath = resolveConfigDependency(
        watchPath && path.resolve(base, watchPath),
        'test dependency',
      );
      if (absolutePath) {
        if (magic === -1) {
          dependencies.add(absolutePath);
          return absolutePath;
        }
        dependencies.add(path.join(absolutePath, './'));
      }
    };

    const watchTestSource = (
      source: string,
      base = configDir,
    ): string | undefined => {
      let filePath = source.replace(/^file:\/\//, '');
      if (filePath.includes('://')) {
        return;
      }

      // Strip a workbook's sheet name or a script's function selector.
      const basename = path.basename(filePath);
      const sheet = /\.xlsx?#/i.exec(basename);
      if (sheet) {
        const suffixLength =
          basename.length - sheet.index - sheet[0].length + 1;
        filePath = filePath.slice(0, -suffixLength);
      }
      const selector = filePath.lastIndexOf(':');
      if (
        selector > 1 &&
        /\.(?:py|[cm]?[jt]s)$/.test(filePath.slice(0, selector))
      ) {
        filePath = filePath.slice(0, selector);
      }
      return watchTestPath(filePath, base);
    };

    const extractInlineTest = (test: PromptfooTestConfig): void => {
      extractVarFiles(test.vars, processFileUrl, configDir);
      extractAssertFiles(test.assert, processFileUrl);
    };

    // Inspect only concrete, declarative files. Never execute a generator or
    // follow a nested reference to determine whether an evaluation can skip.
    let remainingBytes = 4 * 1024 * 1024;
    const inspectTestFile = (
      file: string | undefined,
      rowRelative: boolean,
    ): void => {
      if (
        !file ||
        !/\.(?:ya?ml|jsonl?)$/i.test(file) ||
        !isPathInside(cwd, file) ||
        !fs.existsSync(file)
      ) {
        return;
      }
      try {
        const real = fs.realpathSync(file);
        if (!isPathInside(cwd, real)) {
          throw new Error('Test source resolves outside the workspace');
        }
        dependencies.add(real);
        const stats = fs.statSync(real);
        remainingBytes -= stats.size;
        if (!stats.isFile() || remainingBytes < 0) {
          throw new Error('Cannot safely inspect test source');
        }
        const content = fs.readFileSync(real, 'utf8');
        const rows = /\.jsonl$/i.test(file)
          ? content
              .split('\n')
              .filter((line) => line.trim())
              .map((line) => JSON.parse(line))
          : loadYaml(content, {
              schema: CORE_SCHEMA.withTags(mergeTag),
              maxAliases: 0,
            });
        // Mapping values and assertions use the suite directory. A vars
        // filename or filename list in YAML and list-form tests uses the row.
        const varsBase = rowRelative ? path.dirname(file) : configDir;
        for (const row of (Array.isArray(rows)
          ? rows
          : [rows]) as PromptfooTestConfig[]) {
          extractVarFiles(row.vars, watchTestSource, varsBase);
          extractAssertFiles(row.assert, watchTestSource);
        }
      } catch {
        core.warning(
          'Cannot inspect a test file. Running the evaluation on any change.',
        );
        dependencies.add(`${cwd}${path.sep}`);
      }
    };

    const { defaultTest, tests } = config;
    if (typeof defaultTest === 'string') {
      if (defaultTest.startsWith('file://')) {
        inspectTestFile(
          watchTestPath(defaultTest.slice('file://'.length), configDir),
          false,
        );
      }
    } else if (defaultTest) {
      extractInlineTest(defaultTest);
    }

    for (const test of Array.isArray(tests) ? tests : [tests]) {
      if (typeof test === 'string') {
        inspectTestFile(
          watchTestSource(test),
          Array.isArray(tests) || /\.ya?ml$/i.test(test),
        );
      } else if (test && typeof test.path === 'string') {
        inspectTestFile(watchTestSource(test.path), false);
      } else if (test) {
        extractInlineTest(test);
      }
    }

    // Convert absolute paths back to relative paths from working directory
    return Array.from(dependencies).map((dep) => {
      const relativePath = path.relative(cwd, dep);
      const repositoryPath = relativePath.split(path.sep).join('/');
      // Preserve trailing slash for directories
      if (/[\\/]$/.test(dep) && !repositoryPath.endsWith('/')) {
        return `${repositoryPath || '.'}/`;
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
