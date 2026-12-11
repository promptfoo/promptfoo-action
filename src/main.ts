import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as github from '@actions/github';
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as glob from 'glob/raw';
import { braceExpand, Minimatch } from 'minimatch';
import * as path from 'path';
import type { EvaluateResult, OutputFile } from 'promptfoo';
import { simpleGit } from 'simple-git';
import { getApiHost, validatePromptfooApiKey } from './utils/auth';
import {
  cleanupOldCache,
  createCacheManifest,
  logCacheMetrics,
  setupCacheEnvironment,
} from './utils/cache';
import { extractFileDependencies } from './utils/config';
import {
  ErrorCodes,
  formatErrorMessage,
  PromptfooActionError,
} from './utils/errors';
import { isDirectory } from './utils/fs';
import { type ChangedFile, changedFilesBetween } from './utils/git';
import {
  parseOptionalPercentage,
  parseOptionalPositiveInt,
} from './utils/inputs';
import {
  evaluateRepeatThreshold,
  formatRepeatCommentMarkdown,
  formatRepeatFailureMessage,
} from './utils/thresholds';

const git = simpleGit();
const GITHUB_PULL_REQUEST_FILES_LIMIT = 3000;

function toRepositoryPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function isOutside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

function hasRemovedPrompt(
  removedPaths: Set<string>,
  patterns: string[],
  workspaceRoot: string,
  workingDirectory: string,
  configRepositoryPath: string,
): boolean {
  const removed = Array.from(removedPaths, (filename) =>
    path.resolve(workspaceRoot, filename),
  ).filter(
    (absolute) =>
      !isOutside(workspaceRoot, absolute) &&
      toRepositoryPath(path.relative(workspaceRoot, absolute)) !==
        configRepositoryPath,
  );
  if (removed.length === 0) {
    return false;
  }

  // Share glob.sync's matcher and pattern optimization. Resolve relative
  // patterns under a literal working directory before simplifying "..".
  const options = {
    nocase: process.platform === 'darwin' || process.platform === 'win32',
    nocomment: true,
    nonegate: true,
    optimizationLevel: 2,
  };
  const workingPrefix = glob.escape(toRepositoryPath(workingDirectory), {
    magicalBraces: true,
  });
  const matchers: Minimatch[] = [];
  const traversalVariants = new Set<string>();
  // If we cannot enumerate the variants safely, run all remaining prompts.
  const maxVariants = 256;
  for (const pattern of patterns) {
    // A brace in the first component can introduce an absolute alternative.
    // Anchor each such alternative separately, without expanding braces twice.
    const expandRoots =
      pattern.split('/', 1)[0].includes('{') &&
      new Minimatch(pattern, options).globParts.some((parts) =>
        path.isAbsolute(parts.join('/')),
      );
    const alternatives = braceExpand(pattern, {
      nobrace: !expandRoots,
      braceExpandMax: maxVariants + 1,
    });
    if (alternatives.length > maxVariants) {
      return true;
    }
    for (const alternative of alternatives) {
      const source = path.isAbsolute(alternative)
        ? alternative
        : `${workingPrefix}/${alternative}`;
      const matcher = new Minimatch(source, {
        ...options,
        nobrace: expandRoots,
      });
      matchers.push(matcher);
      for (const parts of matcher.globParts) {
        const variant = parts.join('/');
        if (variant.includes('**/..')) {
          traversalVariants.add(variant);
        }
      }
    }
  }

  // A globstar followed by ".." can consume a directory and then go back,
  // or consume nothing and step above its starting directory.
  const globstarParent = /(^|\/)\*\*\/\.\.(?=\/|$)/;
  let processedVariants = 0;
  for (const variant of traversalVariants) {
    if (++processedVariants > maxVariants) {
      return true;
    }
    if (globstarParent.test(variant)) {
      traversalVariants.add(variant.replace(globstarParent, '$1**'));
      traversalVariants.add(variant.replace(globstarParent, '$1..'));
    } else {
      matchers.push(new Minimatch(variant, { ...options, nobrace: true }));
    }
  }

  return removed.some((absolute) => {
    const file = toRepositoryPath(absolute);
    return matchers.some((matcher) => matcher.match(file));
  });
}

/**
 * Conservatively validates user-controlled git revisions before passing them to
 * git. This action accepts only the revision forms it documents for manual
 * workflow dispatch comparisons.
 */
function validateGitRevision(ref: string): void {
  const safeBranchOrTag =
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(ref) &&
    !ref.includes('..') &&
    !ref.includes('//') &&
    !ref.includes('@{') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.') &&
    !ref.endsWith('.lock');
  const safeHeadRevision = /^HEAD(?:~[1-9][0-9]*|\^[1-9]?)?$/.test(ref);
  const safeCommitSha = /^[0-9a-f]{40}$/i.test(ref);

  if (!safeBranchOrTag && !safeHeadRevision && !safeCommitSha) {
    throw new PromptfooActionError(
      `Invalid Git revision "${ref}"`,
      ErrorCodes.INVALID_GIT_REF,
      'Use a branch/tag name, a 40-character commit SHA, HEAD, HEAD~N, or HEAD^N',
    );
  }
}

function validateCommitSha(sha: string, name: string): void {
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new PromptfooActionError(
      `Invalid ${name} "${sha}": expected a 40-character commit SHA`,
      ErrorCodes.INVALID_GIT_REF,
      'GitHub push payload commits must be full hexadecimal SHAs',
    );
  }
}

function validatePromptfooVersion(version: string): void {
  if (
    version.length > 128 ||
    version.startsWith('-') ||
    !/^[A-Za-z0-9._~^*+-]+$/.test(version)
  ) {
    throw new PromptfooActionError(
      `Invalid promptfoo-version "${version}"`,
      ErrorCodes.INVALID_CONFIGURATION,
      'Use a safe npm version or dist-tag such as "latest", "0.121.12", or "^0.121.0"',
    );
  }
}

const RESERVED_EXIT_CODES = new Set([0, 1, 2, 130]);

function normalizeFailedTestExitCode(raw: string | undefined): {
  value: number;
  warning?: string;
} {
  if (!raw) {
    return { value: 100 };
  }

  const parsed = Number.parseInt(raw, 10);
  const isValid =
    Number.isInteger(parsed) &&
    parsed >= 3 &&
    parsed <= 255 &&
    !RESERVED_EXIT_CODES.has(parsed);

  if (isValid) {
    return { value: parsed };
  }

  return {
    value: 100,
    warning: `PROMPTFOO_FAILED_TEST_EXIT_CODE=${raw} is reserved or invalid. Using default (100).`,
  };
}

function parsePromptfooPassRateThreshold(
  raw: string | undefined,
  isConfigured: boolean,
): number | undefined {
  if (!isConfigured) {
    return undefined;
  }

  const parsed = Number.parseFloat(raw || '');
  if (Number.isNaN(parsed)) {
    return 100;
  }

  return Number.isFinite(parsed) ? parsed : 100;
}

function calculateSuccessRate(stats: {
  successes: number;
  failures: number;
  errors?: number;
}): number | undefined {
  const total = stats.successes + stats.failures + (stats.errors ?? 0);

  if (total === 0) {
    return undefined;
  }

  return (stats.successes / total) * 100;
}

export async function run(): Promise<void> {
  try {
    const openaiApiKey: string = core.getInput('openai-api-key', {
      required: false,
    });
    const azureApiKey: string = core.getInput('azure-api-key', {
      required: false,
    });
    const anthropicApiKey: string = core.getInput('anthropic-api-key', {
      required: false,
    });
    const huggingfaceApiKey: string = core.getInput('huggingface-api-key', {
      required: false,
    });
    const awsAccessKeyId: string = core.getInput('aws-access-key-id', {
      required: false,
    });
    const awsSecretAccessKey: string = core.getInput('aws-secret-access-key', {
      required: false,
    });
    const replicateApiKey: string = core.getInput('replicate-api-key', {
      required: false,
    });
    const palmApiKey: string = core.getInput('palm-api-key', {
      required: false,
    });
    const vertexApiKey: string = core.getInput('vertex-api-key', {
      required: false,
    });
    const cohereApiKey: string = core.getInput('cohere-api-key', {
      required: false,
    });
    const mistralApiKey: string = core.getInput('mistral-api-key', {
      required: false,
    });
    const groqApiKey: string = core.getInput('groq-api-key', {
      required: false,
    });
    const githubToken: string = core.getInput('github-token', {
      required: true,
    });
    const promptsInput = core.getInput('prompts', { required: false });
    const promptFilesGlobs: string[] = promptsInput
      ? promptsInput.split(/\r?\n/).filter((line) => line.trim())
      : [];
    const configPath: string = core.getInput('config', {
      required: true,
    });
    const cachePath: string = core.getInput('cache-path', { required: false });
    const version: string =
      core.getInput('promptfoo-version', { required: false }) || 'latest';
    validatePromptfooVersion(version);
    const workspaceRoot = process.cwd();
    const workingDirectory = path.resolve(
      path.join(
        workspaceRoot,
        core.getInput('working-directory', { required: false }) || '.',
      ),
    );
    const configAbsolutePath = path.resolve(workingDirectory, configPath);
    const configRepositoryPath = toRepositoryPath(
      path.relative(workspaceRoot, configAbsolutePath),
    );
    const noShare: boolean = core.getBooleanInput('no-share', {
      required: false,
    });
    const useConfigPrompts: boolean = core.getBooleanInput(
      'use-config-prompts',
      { required: false },
    );
    const envFiles: string = core.getInput('env-files', { required: false });
    const failOnThreshold = parseOptionalPercentage(
      core.getInput('fail-on-threshold', { required: false }),
      'fail-on-threshold',
    );
    const maxConcurrency = parseOptionalPositiveInt(
      core.getInput('max-concurrency', { required: false }),
      'max-concurrency',
    );
    const noTable: boolean = core.getBooleanInput('no-table', {
      required: false,
    });
    const noProgressBar: boolean = core.getBooleanInput('no-progress-bar', {
      required: false,
    });
    const noCache: boolean = core.getBooleanInput('no-cache', {
      required: false,
    });
    const disableComment: boolean = core.getBooleanInput('disable-comment', {
      required: false,
    });
    const workflowFiles: string = core.getInput('workflow-files', {
      required: false,
    });
    const workflowBase: string = core.getInput('workflow-base', {
      required: false,
    });
    const forceRun: boolean = core.getBooleanInput('force-run', {
      required: false,
    });
    const repeat = parseOptionalPositiveInt(
      core.getInput('repeat', { required: false }),
      'repeat',
    );
    const repeatMinPass = parseOptionalPositiveInt(
      core.getInput('repeat-min-pass', { required: false }),
      'repeat-min-pass',
    );

    // Cross-field validation for repeat inputs
    if (repeat !== undefined && repeat < 2) {
      throw new PromptfooActionError(
        'repeat must be at least 2 (omit it to run tests once)',
        ErrorCodes.INVALID_CONFIGURATION,
        'Provide a value like 3 to run each test 3 times',
      );
    }
    if (repeatMinPass !== undefined) {
      if (repeat === undefined) {
        throw new PromptfooActionError(
          'repeat-min-pass requires repeat to be set (e.g., repeat: 3)',
          ErrorCodes.INVALID_CONFIGURATION,
          'Set repeat to the number of times each test should run',
        );
      }
      if (repeatMinPass > repeat) {
        throw new PromptfooActionError(
          `repeat-min-pass (${repeatMinPass}) cannot exceed repeat (${repeat})`,
          ErrorCodes.INVALID_CONFIGURATION,
          `Set repeat-min-pass to at most ${repeat}`,
        );
      }
    }

    // Load .env files if specified
    if (envFiles) {
      const envFileList = envFiles
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean);
      for (const envFile of envFileList) {
        const envFilePath = path.join(workingDirectory, envFile);
        if (fs.existsSync(envFilePath)) {
          core.info(`Loading environment variables from ${envFilePath}`);
          // Use override: true to allow later files to override earlier ones
          const result = dotenv.config({
            path: envFilePath,
            override: true,
            quiet: true,
          });
          if (result.error) {
            throw new PromptfooActionError(
              `Failed to load ${envFilePath}: ${result.error.message}`,
              ErrorCodes.ENV_FILE_LOAD_ERROR,
              `Check that the file exists and has valid .env format`,
            );
          } else {
            core.info(`Successfully loaded ${envFilePath}`);
          }
        } else {
          throw new PromptfooActionError(
            `Environment file ${envFilePath} not found`,
            ErrorCodes.ENV_FILE_NOT_FOUND,
            `Make sure the file path is correct relative to ${workingDirectory}`,
          );
        }
      }
    }

    const providerInputs = {
      OPENAI_API_KEY: openaiApiKey,
      AZURE_OPENAI_API_KEY: azureApiKey,
      ANTHROPIC_API_KEY: anthropicApiKey,
      HF_API_TOKEN: huggingfaceApiKey,
      AWS_ACCESS_KEY_ID: awsAccessKeyId,
      AWS_SECRET_ACCESS_KEY: awsSecretAccessKey,
      REPLICATE_API_KEY: replicateApiKey,
      PALM_API_KEY: palmApiKey,
      VERTEX_API_KEY: vertexApiKey,
      COHERE_API_KEY: cohereApiKey,
      MISTRAL_API_KEY: mistralApiKey,
      GROQ_API_KEY: groqApiKey,
    };
    const providerOverrides: Record<string, string> = {};
    for (const [name, inputValue] of Object.entries(providerInputs)) {
      const environmentValue = process.env[name];
      if (environmentValue && environmentValue !== inputValue) {
        core.setSecret(environmentValue);
      }
      if (inputValue) {
        core.setSecret(inputValue);
        providerOverrides[name] = inputValue;
      }
    }
    if (process.env.PROMPTFOO_API_KEY) {
      core.setSecret(process.env.PROMPTFOO_API_KEY);
    }
    core.setSecret(githubToken);
    const octokit = github.getOctokit(githubToken);

    const event = github.context.eventName;
    let changedFiles: ChangedFile[] = [];
    let manualFileList = false;
    let isPullRequest = false;
    let pullRequestNumber: number | undefined;

    // Handle different event types
    if (event === 'pull_request' || event === 'pull_request_target') {
      const pullRequest = github.context.payload.pull_request;
      if (!pullRequest) {
        throw new Error('No pull request found in context.');
      }
      isPullRequest = true;
      pullRequestNumber = pullRequest.number;

      const pullRequestFiles = await octokit.paginate(
        octokit.rest.pulls.listFiles,
        {
          ...github.context.repo,
          pull_number: pullRequestNumber,
          per_page: 100,
        },
      );
      if (pullRequestFiles.length >= GITHUB_PULL_REQUEST_FILES_LIMIT) {
        core.warning(
          `GitHub only returns the first ${GITHUB_PULL_REQUEST_FILES_LIMIT} files changed in a pull request. Processing all matching prompt files to avoid missing changes.`,
        );
      } else {
        changedFiles = pullRequestFiles;
      }
    } else if (event === 'workflow_dispatch') {
      core.info('Running in workflow_dispatch mode');

      // For workflow_dispatch, we can either:
      // 1. Accept a list of files as input
      // 2. Compare against a base branch/commit
      // 3. Run on all prompt files

      // Priority: action inputs > workflow inputs > defaults
      const filesInput = workflowFiles || github.context.payload.inputs?.files;
      const compareBase: string =
        workflowBase || github.context.payload.inputs?.base || 'HEAD~1';

      if (filesInput) {
        // Option 1: Use provided file list
        manualFileList = true;
        changedFiles = filesInput
          .split(/\r?\n/)
          .filter(Boolean)
          .map((filename: string) => ({ filename }));
        core.info(`Using ${changedFiles.length} manually specified files`);
      } else {
        // Option 2: Compare against base (default to previous commit)
        validateGitRevision(compareBase);
        try {
          changedFiles = await changedFilesBetween(git, compareBase, 'HEAD');
          core.info(
            `Comparing against ${compareBase}, found ${changedFiles.length} changed files`,
          );
        } catch (error) {
          // Option 3: If comparison fails, we'll process all matching prompt files
          core.warning(
            `Could not compare against ${compareBase}: ${error}. Will process all matching prompt files.`,
          );
        }
      }
    } else if (event === 'push') {
      core.info('Running in push mode');

      // For push events, compare the before and after commits
      const beforeSha = github.context.payload.before;
      const afterSha = github.context.payload.after || github.context.sha;

      if (
        beforeSha &&
        afterSha &&
        beforeSha !== '0000000000000000000000000000000000000000'
      ) {
        validateCommitSha(beforeSha, 'before commit');
        validateCommitSha(afterSha, 'after commit');
        try {
          changedFiles = await changedFilesBetween(git, beforeSha, afterSha);
          core.info(
            `Comparing ${beforeSha}..${afterSha}, found ${changedFiles.length} changed files`,
          );
        } catch (error) {
          core.warning(
            `Could not compare commits: ${error}. Will process all matching prompt files.`,
          );
        }
      } else {
        // First commit or unable to get before SHA
        core.info(
          'Unable to determine changed files from push event. Will process all matching prompt files.',
        );
      }
    } else {
      core.warning(
        `This action is designed to run on pull request, push, or workflow_dispatch events, but a "${event}" event was received. Will process all matching prompt files.`,
      );
    }

    const currentPrompts = new Map<string, string>();
    for (const pattern of promptFilesGlobs) {
      const matches = glob.sync(pattern, {
        cwd: workingDirectory,
        nodir: true,
      });
      for (const file of matches) {
        const absoluteFile = path.resolve(workingDirectory, file);
        const repositoryFile = toRepositoryPath(
          path.relative(workspaceRoot, absoluteFile),
        );
        if (repositoryFile !== configRepositoryPath) {
          currentPrompts.set(
            repositoryFile,
            toRepositoryPath(path.relative(workingDirectory, absoluteFile)),
          );
        }
      }
    }

    const changedPaths = new Set<string>();
    const removedPaths = new Set<string>();
    for (const { filename, previous_filename, status } of changedFiles) {
      changedPaths.add(filename);
      if (status === 'renamed' && previous_filename) {
        changedPaths.add(previous_filename);
        if (!currentPrompts.has(filename)) {
          removedPaths.add(previous_filename);
        }
      }
      if (
        status === 'removed' ||
        (manualFileList && !currentPrompts.has(filename))
      ) {
        removedPaths.add(filename);
      }
    }

    const evaluatedAfterPromptRemoval = hasRemovedPrompt(
      removedPaths,
      promptFilesGlobs,
      workspaceRoot,
      workingDirectory,
      configRepositoryPath,
    );
    if (evaluatedAfterPromptRemoval) {
      core.warning(
        'A monitored prompt was removed or moved outside the configured prompt globs. Processing all remaining matching prompt files.',
      );
    }

    const configChanged = changedPaths.has(configRepositoryPath);
    let dependencyChanged = false;
    if (
      changedPaths.size > 0 &&
      !configChanged &&
      !evaluatedAfterPromptRemoval
    ) {
      const dependencies = extractFileDependencies(configAbsolutePath);
      const paths = [...changedPaths];
      dependencyChanged = dependencies.some((dep) => {
        if (changedPaths.has(dep)) {
          return true;
        }
        if (!dep.endsWith('/') && !isDirectory(dep)) {
          return false;
        }
        const prefix = dep.endsWith('/') ? dep : `${dep}/`;
        return paths.some((file) => file.startsWith(prefix));
      });

      if (dependencyChanged) {
        core.info('Detected changes in config file dependencies');
      }
    }

    const evaluateAllPrompts =
      changedPaths.size === 0 ||
      evaluatedAfterPromptRemoval ||
      configChanged ||
      dependencyChanged;
    const promptFiles = Array.from(currentPrompts)
      .filter(([file]) => evaluateAllPrompts || changedPaths.has(file))
      .map(([, prompt]) => prompt);

    if (
      !forceRun &&
      promptFiles.length < 1 &&
      !evaluateAllPrompts &&
      promptFilesGlobs.length > 0
    ) {
      // We have changed files info but no prompt files were modified
      // Only skip if prompts were actually specified
      core.info('No LLM prompt, config files, or dependencies were modified.');
      return;
    }

    const evaluationPrompts = useConfigPrompts ? [] : promptFiles;
    if (evaluationPrompts.length > 0) {
      const realWorkspace = fs.realpathSync(workspaceRoot);
      for (const file of evaluationPrompts) {
        const absolute = path.resolve(workingDirectory, file);
        if (
          file.includes('\0') ||
          /[\r\n]/.test(file) ||
          /\.(?:[cm]?[jt]s|py|go|rb):/i.test(file) ||
          glob.hasMagic(absolute, { windowsPathsNoEscape: true })
        ) {
          throw new PromptfooActionError(
            'A matched prompt filename can be interpreted as Promptfoo path syntax',
            ErrorCodes.INVALID_CONFIGURATION,
            'Use prompt filenames without line breaks, function selectors, or glob syntax.',
          );
        }
        if (
          isOutside(workspaceRoot, absolute) ||
          isOutside(realWorkspace, fs.realpathSync(absolute))
        ) {
          throw new PromptfooActionError(
            'Prompt files must stay within the repository workspace',
            ErrorCodes.INVALID_CONFIGURATION,
            'Configure prompt globs and symlinks that resolve inside the checkout.',
          );
        }
      }
    }

    if (forceRun) {
      core.info('Force run enabled - running evaluation regardless of changes');
    }

    if (evaluateAllPrompts && !useConfigPrompts) {
      core.info(
        `Processing all matching prompt files: ${promptFiles.join(', ')}`,
      );
    }

    // Set up caching environment for optimal performance
    core.startGroup('Setting up cache');
    const resolvedCachePath = cachePath
      ? path.resolve(workingDirectory, cachePath)
      : undefined;
    setupCacheEnvironment(resolvedCachePath);

    // Clean up old cache entries in CI to prevent unbounded growth
    if (process.env.CI === 'true') {
      const cleanedCount = await cleanupOldCache(
        process.env.PROMPTFOO_CACHE_PATH ||
          resolvedCachePath ||
          path.join(process.env.HOME || '/tmp', '.promptfoo', 'cache'),
        7 * 24 * 60 * 60, // 7 days
      );
      if (cleanedCount > 0) {
        core.info(`Cleaned ${cleanedCount} old cache entries`);
      }
    }

    // Log initial cache metrics
    const cacheDir =
      process.env.PROMPTFOO_CACHE_PATH ||
      resolvedCachePath ||
      path.join(process.env.HOME || '/tmp', '.promptfoo', 'cache');
    await logCacheMetrics(cacheDir);
    core.endGroup();

    // Use a unique output file path so stale results from a previous run
    // cannot influence the current run's comments, thresholds, or pass/fail.
    const outputFile = path.join(
      workingDirectory,
      `output-${Date.now()}-${globalThis.crypto.randomUUID()}.json`,
    );
    let promptfooArgs = ['eval', '-c', configPath, '-o', outputFile];
    if (evaluationPrompts.length > 0) {
      promptfooArgs = promptfooArgs.concat([
        '--prompts',
        ...evaluationPrompts.map((file) =>
          file.replace(/^(?=-|exec:|file:\/\/)/, './'),
        ),
      ]);
    }
    // Check if sharing is enabled and validate authentication upfront
    if (noShare) {
      // Override config-level sharing as well as the action's default behavior.
      promptfooArgs.push('--no-share');
    } else {
      const promptfooApiKey = process.env.PROMPTFOO_API_KEY;
      const hasRemoteConfig = process.env.PROMPTFOO_REMOTE_API_BASE_URL;

      if (promptfooApiKey) {
        // Validate API key before running eval to fail fast
        core.info('Validating Promptfoo API key...');
        await validatePromptfooApiKey(promptfooApiKey, getApiHost());
        core.info('✓ Promptfoo API key validated');
        promptfooArgs.push('--share');
      } else if (hasRemoteConfig) {
        // For self-hosted instances with custom API URLs, skip validation
        // as they may use different authentication mechanisms
        core.info(
          'Using custom PROMPTFOO_REMOTE_API_BASE_URL. Skipping API key validation.',
        );
        promptfooArgs.push('--share');
      } else {
        core.info(
          'Sharing is enabled but no authentication found (PROMPTFOO_API_KEY or PROMPTFOO_REMOTE_API_BASE_URL). ' +
            'Skipping share step. To enable sharing, set PROMPTFOO_API_KEY as an environment variable.',
        );
        // Prevent a config-level share setting from bypassing this guard.
        promptfooArgs.push('--no-share');
      }
    }
    if (maxConcurrency !== undefined) {
      promptfooArgs.push('--max-concurrency', maxConcurrency.toString());
    }
    if (noTable) {
      promptfooArgs.push('--no-table');
    }
    if (noProgressBar) {
      promptfooArgs.push('--no-progress-bar');
    }
    if (noCache) {
      promptfooArgs.push('--no-cache');
    }
    if (repeat !== undefined) {
      promptfooArgs.push('--repeat', repeat.toString());
      core.info(`Running each test ${repeat} times (--repeat ${repeat})`);
      if (repeatMinPass !== undefined) {
        core.info(
          `Per-test minimum: ${repeatMinPass} of ${repeat} runs must pass`,
        );
      }
    }

    const normalizedFailedTestExitCode = normalizeFailedTestExitCode(
      process.env.PROMPTFOO_FAILED_TEST_EXIT_CODE,
    );
    if (normalizedFailedTestExitCode.warning) {
      core.warning(normalizedFailedTestExitCode.warning);
    }
    const failedTestExitCode = normalizedFailedTestExitCode.value;
    const hasPromptfooPassRateThreshold =
      'PROMPTFOO_PASS_RATE_THRESHOLD' in process.env;
    const promptfooPassRateThreshold = parsePromptfooPassRateThreshold(
      process.env.PROMPTFOO_PASS_RATE_THRESHOLD,
      hasPromptfooPassRateThreshold,
    );

    // Build environment for promptfoo execution
    // Environment variables from workflow context (process.env) are used as fallback for API keys.
    // Action inputs (if provided) take precedence and override environment variables.
    const env = {
      ...process.env, // Includes cache settings and environment variable fallbacks
      ...providerOverrides,
      ...(process.env.PROMPTFOO_FAILED_TEST_EXIT_CODE
        ? { PROMPTFOO_FAILED_TEST_EXIT_CODE: failedTestExitCode.toString() }
        : {}),
    };
    // Use ignoreReturnCode so we can inspect the exit code and still read output.
    // Promptfoo exits non-zero when any test fails — we want to post PR comments
    // and evaluate thresholds before deciding whether to fail the action.
    // See: https://github.com/promptfoo/promptfoo-action/issues/786
    const exitCode = await exec.exec(
      'npx',
      [`promptfoo@${version}`, ...promptfooArgs],
      { env, cwd: workingDirectory, ignoreReturnCode: true },
    );

    // Promptfoo uses specific exit codes:
    //   0   = all tests passed
    //   100 = some tests failed (configurable via PROMPTFOO_FAILED_TEST_EXIT_CODE)
    //   1   = general error (config, runtime, API keys)
    //   2   = deprecated flag
    // We only suppress the failed-test exit code when repeat-min-pass passes.
    // All other non-zero exits are always hard failures.
    // Exit codes must be 3-255 to be usable:
    //   - 0, 1, 2, 130 are reserved (success, general error, deprecated flag, SIGINT)
    //   - Values > 255 wrap at the OS boundary (e.g., 300 becomes 44), so they
    //     won't match what the process actually exits with
    const isTestFailureExit = exitCode === failedTestExitCode;
    const isHardFailure = exitCode !== 0 && !isTestFailureExit;

    // Hard failures (config errors, runtime crashes) should fail immediately
    // before we try to read output — there's nothing useful to report.
    if (isHardFailure) {
      throw new PromptfooActionError(
        `Promptfoo exited with unexpected code ${exitCode}`,
        ErrorCodes.PROMPTFOO_EXECUTION_FAILED,
        'This indicates a configuration or runtime error, not just failed tests. Check the logs above for details.',
      );
    }

    // Read output file - promptfoo writes output.json even when tests fail
    // We try to read it so we can post PR comments with the results
    let output: OutputFile;
    try {
      const outputContent = fs.readFileSync(outputFile, 'utf8');
      output = JSON.parse(outputContent) as OutputFile;
    } catch (error) {
      if (isTestFailureExit) {
        throw new PromptfooActionError(
          `Promptfoo tests failed (exit code ${exitCode}) but no output was generated`,
          ErrorCodes.PROMPTFOO_EXECUTION_FAILED,
          'Check that your promptfoo configuration is valid and all required API keys are set',
        );
      }
      throw new PromptfooActionError(
        `Failed to read or parse output file: ${error instanceof Error ? error.message : String(error)}`,
        ErrorCodes.INVALID_OUTPUT_FILE,
        'This usually happens when promptfoo fails to generate valid output. Check the logs above for more details',
      );
    }

    // Clean up the per-run output file
    try {
      fs.unlinkSync(outputFile);
    } catch {
      // best effort cleanup
    }

    // Log final cache metrics and create manifest
    core.startGroup('Cache metrics after evaluation');
    await logCacheMetrics(cacheDir);
    await createCacheManifest(cacheDir);
    core.endGroup();

    // Evaluate repeat threshold early so we can include results in PR comments
    let repeatCheckResult:
      | ReturnType<typeof evaluateRepeatThreshold>
      | undefined;
    if (repeatMinPass !== undefined && repeat !== undefined) {
      const repeatCount = repeat;
      // Runtime validation: extract and validate output.results structure
      const rawResults = (output.results as { results?: unknown }).results;

      // Validate that results is an array
      if (!Array.isArray(rawResults)) {
        throw new PromptfooActionError(
          `Invalid output format: expected output.results.results to be an array, got ${typeof rawResults}`,
          ErrorCodes.REPEAT_CHECK_FAILED,
          'The evaluation output may be malformed or truncated. Check promptfoo logs for errors.',
        );
      }

      // Validate that each element has minimal EvaluateResult shape
      for (let i = 0; i < rawResults.length; i++) {
        const item = rawResults[i];
        if (!item || typeof item !== 'object') {
          throw new PromptfooActionError(
            `Invalid result at index ${i}: expected object, got ${typeof item}`,
            ErrorCodes.REPEAT_CHECK_FAILED,
            'The evaluation output contains invalid result entries. Check promptfoo logs for errors.',
          );
        }
        // Check for essential fields that EvaluateResult should have
        const result = item as Record<string, unknown>;
        if (typeof result.promptIdx !== 'number') {
          throw new PromptfooActionError(
            `Invalid result at index ${i}: missing or invalid 'promptIdx' field`,
            ErrorCodes.REPEAT_CHECK_FAILED,
            'The evaluation output contains malformed result entries. Check promptfoo logs for errors.',
          );
        }
        if (typeof result.success !== 'boolean') {
          throw new PromptfooActionError(
            `Invalid result at index ${i}: missing or invalid 'success' field`,
            ErrorCodes.REPEAT_CHECK_FAILED,
            'The evaluation output contains malformed result entries. Check promptfoo logs for errors.',
          );
        }
      }

      // Safe to cast after validation
      const results = rawResults as EvaluateResult[];

      if (results.length === 0) {
        throw new PromptfooActionError(
          'No test results found - cannot check per-test repeat threshold',
          ErrorCodes.REPEAT_CHECK_FAILED,
          'Ensure your configuration includes valid tests to run',
        );
      }
      // repeat is guaranteed defined by cross-field validation above
      repeatCheckResult = evaluateRepeatThreshold(
        results,
        repeatMinPass,
        repeatCount,
      );
    }

    const promptfooSuiteSuccessRate = calculateSuccessRate(
      output.results.stats,
    );

    const { successes, failures, errors = 0 } = output.results.stats;

    // Comment on PR or output results
    if (isPullRequest && pullRequestNumber && !disableComment) {
      const listedPrompts = evaluationPrompts.slice(0, 10).join(', ');
      const remainingPrompts = evaluationPrompts.length - 10;
      const promptDescription =
        evaluationPrompts.length > 0
          ? `LLM prompts were evaluated in these files: ${listedPrompts}${remainingPrompts > 0 ? ` and ${remainingPrompts} more` : ''}.`
          : `LLM prompts were evaluated from the config${evaluatedAfterPromptRemoval && promptFiles.length === 0 ? ' (no prompt files remain)' : ''}.`;
      let body = `⚠️ ${promptDescription}

| Success | Failure | Error |
|---------|---------|-------|
| ${successes} | ${failures} | ${errors} |

`;
      if (repeatCheckResult) {
        body += formatRepeatCommentMarkdown(repeatCheckResult.summary);
        body += '\n';
      }
      if (output.shareableUrl) {
        body += `**» [View eval results](${output.shareableUrl}) «**`;
      } else {
        body += '**» View eval results in CI console «**';
      }
      await octokit.rest.issues.createComment({
        ...github.context.repo,
        issue_number: pullRequestNumber,
        body,
      });
    } else if (!isPullRequest) {
      // For non-PR workflows, output results to workflow summary

      const summary = core.summary
        .addHeading('Promptfoo Evaluation Results')
        .addTable([
          [
            { data: 'Metric', header: true },
            { data: 'Count', header: true },
          ],
          ['Success', successes.toString()],
          ['Failure', failures.toString()],
          ['Error', errors.toString()],
        ]);

      if (evaluationPrompts.length > 0) {
        summary.addHeading('Evaluated Files', 3);
        summary.addList(evaluationPrompts);
      }

      if (repeatCheckResult) {
        summary.addHeading('Repeat Check', 3);
        summary.addRaw(formatRepeatCommentMarkdown(repeatCheckResult.summary));
      }

      if (output.shareableUrl) {
        summary.addLink('View detailed results', output.shareableUrl);
      } else {
        summary.addRaw('View eval results in CI console');
      }

      await summary.write();

      // Also output to console
      core.info('=== Promptfoo Evaluation Results ===');
      core.info(`Success: ${successes}`);
      core.info(`Failure: ${failures}`);
      core.info(`Error: ${errors}`);
      if (output.shareableUrl) {
        core.info(`View results: ${output.shareableUrl}`);
      }
    }

    // Check if we should fail based on threshold
    let suiteThresholdPassed = false;
    if (failOnThreshold !== undefined) {
      const successRate = calculateSuccessRate(output.results.stats);

      if (successRate === undefined) {
        throw new PromptfooActionError(
          `No tests were run - cannot calculate success rate`,
          ErrorCodes.THRESHOLD_NOT_MET,
          `Ensure your configuration includes valid tests to run`,
        );
      }

      if (successRate < failOnThreshold) {
        throw new PromptfooActionError(
          `Evaluation success rate (${successRate.toFixed(
            2,
          )}%) is below the required threshold (${failOnThreshold}%)`,
          ErrorCodes.THRESHOLD_NOT_MET,
          `Consider adjusting your prompts or lowering the threshold`,
        );
      }

      core.info(
        `Suite threshold passed: ${successRate.toFixed(2)}% >= ${failOnThreshold}%`,
      );
      suiteThresholdPassed = true;
    }

    // Preserve promptfoo's own explicit pass-rate threshold when this action
    // suppresses Promptfoo's default failed-test exit code.
    if (
      promptfooPassRateThreshold !== undefined &&
      promptfooSuiteSuccessRate !== undefined &&
      promptfooSuiteSuccessRate < promptfooPassRateThreshold
    ) {
      throw new PromptfooActionError(
        `Evaluation success rate (${promptfooSuiteSuccessRate.toFixed(
          2,
        )}%) is below PROMPTFOO_PASS_RATE_THRESHOLD (${promptfooPassRateThreshold}%)`,
        ErrorCodes.THRESHOLD_NOT_MET,
        'Consider adjusting your prompts or lowering PROMPTFOO_PASS_RATE_THRESHOLD',
      );
    }

    if (
      promptfooPassRateThreshold !== undefined &&
      promptfooSuiteSuccessRate !== undefined
    ) {
      core.info(
        `Promptfoo pass-rate threshold passed: ${promptfooSuiteSuccessRate.toFixed(
          2,
        )}% >= ${promptfooPassRateThreshold}%`,
      );
    }

    // Check per-test repeat threshold (already computed above for PR comments)
    if (repeatCheckResult) {
      if (repeatCheckResult.passed) {
        core.info(
          `Repeat check passed: all ${repeatCheckResult.summary.totalGroups} test(s) met minimum (${repeatCheckResult.summary.minPass} of ${repeatCheckResult.summary.repeatCount})`,
        );
      } else {
        throw new PromptfooActionError(
          formatRepeatFailureMessage(repeatCheckResult.summary),
          ErrorCodes.REPEAT_CHECK_FAILED,
          'Consider adjusting your prompts or lowering repeat-min-pass',
        );
      }
    }

    // Handle the failed-test exit code.
    // When thresholds are configured, the user explicitly opts into tolerating
    // some test failures. Suppress only Promptfoo's test-failure exit after the
    // configured action-level thresholds have passed.
    if (isTestFailureExit) {
      const repeatThresholdPassed =
        repeatMinPass !== undefined && repeatCheckResult?.passed;
      if (suiteThresholdPassed || repeatThresholdPassed) {
        const passedThresholds = [
          suiteThresholdPassed ? 'suite threshold' : undefined,
          repeatThresholdPassed ? 'repeat minimum' : undefined,
        ].filter(Boolean);
        core.info(
          `Promptfoo exited with test-failure code ${exitCode}, but ${passedThresholds.join(
            ' and ',
          )} passed.`,
        );
      } else {
        throw new PromptfooActionError(
          `Promptfoo evaluation failed (exit code ${exitCode})`,
          ErrorCodes.PROMPTFOO_EXECUTION_FAILED,
          'Some tests failed. Check the eval results for details.',
        );
      }
    }
  } catch (error) {
    if (error instanceof Error) {
      handleError(error);
    } else {
      handleError(new Error(String(error)));
    }
  }
}

export function handleError(error: Error): void {
  core.setFailed(formatErrorMessage(error));
}

/* v8 ignore next 3 -- packaged action bootstrap */
if (require.main === module) {
  run();
}
