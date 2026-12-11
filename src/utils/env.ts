import * as dotenv from 'dotenv';
import * as fs from 'fs';
import { devNull } from 'os';
import * as path from 'path';
import { ErrorCodes, PromptfooActionError } from './errors';
import { isPathInside } from './fs';

// Protect the action's runner, auth, cache, and result policy, as well as
// startup controls for npm, Git, and the interpreters used during evaluation.
const FORBIDDEN_ENV_FILE_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'API_HOST',
  'APPDATA',
  'AWS_CONFIG_FILE',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_EC2_METADATA_SERVICE_ENDPOINT',
  'AWS_ENDPOINT_URL',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AZURE_AI_PROJECT_URL',
  'AZURE_API_BASE_URL',
  'AZURE_API_HOST',
  'AZURE_AUTHORITY_HOST',
  'AZURE_CONTENT_SAFETY_ENDPOINT',
  'AZURE_ENDPOINT',
  'AZURE_OPENAI_API_BASE_URL',
  'AZURE_OPENAI_API_HOST',
  'AZURE_OPENAI_BASE_URL',
  'AZURE_OPENAI_ENDPOINT',
  'BASH_ENV',
  'CI',
  'COHERE_API_BASE_URL',
  'COMSPEC',
  'ENV',
  'ESBUILD_BINARY_PATH',
  'GOOGLE_API_BASE_URL',
  'GOOGLE_API_HOST',
  'GROQ_API_BASE_URL',
  'HF_API_BASE_URL',
  'HF_ENDPOINT',
  'HF_INFERENCE_ENDPOINT',
  'HOME',
  'HUGGINGFACE_API_BASE_URL',
  'LOCALAPPDATA',
  'MISTRAL_API_BASE_URL',
  'MISTRAL_API_HOST',
  'NODE_COMPILE_CACHE',
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_PRESERVE_SYMLINKS',
  'NODE_REDIRECT_WARNINGS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_USE_ENV_PROXY',
  'NODE_USE_SYSTEM_CA',
  'NODE_V8_COVERAGE',
  'OPENAI_API_BASE_URL',
  'OPENAI_API_HOST',
  'OPENAI_BASE_URL',
  'PALM_API_HOST',
  'PATHEXT',
  'PERL5OPT',
  'PROMPTFOO_API_KEY',
  'PROMPTFOO_CA_CERT_PATH',
  'PROMPTFOO_CLOUD_API_URL',
  'PROMPTFOO_CLOUD_AUTH_HEADER',
  'PROMPTFOO_CONFIG_DIR',
  'PROMPTFOO_FAILED_TEST_EXIT_CODE',
  'PROMPTFOO_INSECURE_SSL',
  'PROMPTFOO_PASS_RATE_THRESHOLD',
  'PROMPTFOO_PYTHON',
  'PROMPTFOO_REMOTE_API_BASE_URL',
  'PROMPTFOO_RUBY',
  'PYTHONEXECUTABLE',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'REPLICATE_BASE_URL',
  'RUBYOPT',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'USERPROFILE',
  'VERTEX_API_HOST',
  'XDG_CONFIG_HOME',
]);

const FORBIDDEN_ENV_FILE_PREFIXES = [
  'ACTIONS_',
  'AWS_ENDPOINT_URL_',
  'DOTENV_',
  'DYLD_',
  'GITHUB_',
  'GIT_',
  'LD_',
  'OPENSSL_',
  'PROMPTFOO_CACHE_',
  'RUNNER_',
];

// npm merges all case variants of PATH even on POSIX. Proxy consumers also
// accept lowercase aliases, and npm treats npm_config_* case-insensitively.
const CASE_INSENSITIVE_KEYS = new Set([
  'ALL_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'PATH',
]);

export function findForbiddenEnvFileKey(
  environment: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return Object.keys(environment).find((key) => {
    const upperCaseKey = key.toUpperCase();
    if (
      CASE_INSENSITIVE_KEYS.has(upperCaseKey) ||
      upperCaseKey.startsWith('NPM_CONFIG_')
    ) {
      return true;
    }
    const normalizedKey = platform === 'win32' ? upperCaseKey : key;
    return (
      FORBIDDEN_ENV_FILE_KEYS.has(normalizedKey) ||
      FORBIDDEN_ENV_FILE_PREFIXES.some((prefix) =>
        normalizedKey.startsWith(prefix),
      )
    );
  });
}

export function readEnvironmentFile(
  envFilePath: string,
): Record<string, string> {
  // Parse into an isolated object so untrusted values cannot affect this action
  // or a child process before they have passed the process-control check.
  const fileEnvironment: Record<string, string> = Object.create(null);
  const result = dotenv.config({
    path: envFilePath,
    override: true,
    processEnv: fileEnvironment,
    quiet: true,
  });

  if (result.error) {
    throw new PromptfooActionError(
      `Failed to load ${envFilePath}: ${result.error.message}`,
      ErrorCodes.ENV_FILE_LOAD_ERROR,
      'Check that the file exists and has valid .env format',
    );
  }

  const forbiddenKey = findForbiddenEnvFileKey(fileEnvironment);
  if (forbiddenKey) {
    throw new PromptfooActionError(
      `Environment file ${envFilePath} sets forbidden process-control variable ${forbiddenKey}`,
      ErrorCodes.INVALID_CONFIGURATION,
      'Remove process, authentication-routing, and evaluation-policy control variables from repository environment files. Configure trusted controls in the workflow environment instead.',
    );
  }

  return fileEnvironment;
}

// Prepare only the values that Promptfoo should receive after npm exits its
// setup phase. Never apply checkout values to the action or the npm process.
export function evaluationEnvironment(
  workingDirectory: string,
  envFiles: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const files = envFiles
    .split(',')
    .map((file) => file.trim())
    .filter(Boolean)
    .map((file) => path.join(workingDirectory, file));
  const values: Record<string, string> = Object.create(null);

  // A checkout subdirectory may reference its siblings. An explicitly chosen
  // external working directory forms its own boundary. Choose it lexically so
  // a symlink inside the checkout cannot silently expand that boundary.
  const workspace = process.cwd();
  const root = isPathInside(workspace, workingDirectory)
    ? workspace
    : workingDirectory;
  const readFile = (file: string) => {
    const resolved = fs.realpathSync(file);
    if (
      !isPathInside(root, file) ||
      !isPathInside(fs.realpathSync(root), resolved) ||
      !fs.statSync(resolved).isFile()
    ) {
      throw new PromptfooActionError(
        `Unsafe environment file: ${file}`,
        ErrorCodes.INVALID_CONFIGURATION,
        `Use a regular file that resolves inside ${root}.`,
      );
    }
    return readEnvironmentFile(resolved);
  };

  const defaultFile = path.join(workingDirectory, '.env');
  const trustedPath = process.env.DOTENV_PATH ?? process.env.DOTENV_CONFIG_PATH;
  if (!trustedPath) {
    // Promptfoo can reload .env at startup and during eval. Use a single
    // validated snapshot, even if the file appears or changes after this check.
    values.DOTENV_PATH = devNull;
    values.DOTENV_CONFIG_PATH = devNull;
    if (!files.includes(defaultFile) && fs.existsSync(defaultFile)) {
      for (const [key, value] of Object.entries(readFile(defaultFile))) {
        if (process.env[key] === undefined) {
          values[platform === 'win32' ? key.toUpperCase() : key] = value;
        }
      }
    }
  }

  for (const file of files) {
    if (!fs.existsSync(file)) {
      throw new PromptfooActionError(
        `Environment file ${file} not found`,
        ErrorCodes.ENV_FILE_NOT_FOUND,
        `Make sure the file path is correct relative to ${workingDirectory}`,
      );
    }
    for (const [key, value] of Object.entries(readFile(file))) {
      values[platform === 'win32' ? key.toUpperCase() : key] = value;
    }
  }
  return values;
}
