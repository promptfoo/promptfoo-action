import * as dotenv from 'dotenv';
import { ErrorCodes, PromptfooActionError } from './errors';

// Protect the action's runner, auth, cache, and result policy, as well as
// startup controls for npm, Git, and the interpreters used during evaluation.
const FORBIDDEN_ENV_FILE_KEYS = new Set([
  'APPDATA',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'BASH_ENV',
  'CI',
  'COMSPEC',
  'ENV',
  'HOME',
  'LOCALAPPDATA',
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
  'PATHEXT',
  'PERL5OPT',
  'PROMPTFOO_API_KEY',
  'PROMPTFOO_CLOUD_API_URL',
  'PROMPTFOO_CONFIG_DIR',
  'PROMPTFOO_FAILED_TEST_EXIT_CODE',
  'PROMPTFOO_PASS_RATE_THRESHOLD',
  'PROMPTFOO_REMOTE_API_BASE_URL',
  'PYTHONEXECUTABLE',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
]);

const FORBIDDEN_ENV_FILE_PREFIXES = [
  'ACTIONS_',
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
