import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  evaluationEnvironment,
  findForbiddenEnvFileKey,
  readEnvironmentFile,
} from '../src/utils/env';
import { ErrorCodes, PromptfooActionError } from '../src/utils/errors';

// These tests exercise the real `dotenv` parser and real files on disk, unlike
// the integration tests in main.test.ts which mock `dotenv`. They lock in the
// isolation guarantee (a rejected file must not leak any value) end-to-end.

describe('findForbiddenEnvFileKey', () => {
  test('returns undefined for benign application variables', () => {
    expect(
      findForbiddenEnvFileKey({
        OPENAI_API_KEY: 'sk-test',
        NODE_ENV: 'production',
        CUSTOM_PROVIDER_SETTING: 'value',
      }),
    ).toBeUndefined();
  });

  test('intentionally allows interpreter module-path variables', () => {
    // PYTHONPATH/RUBYLIB/PERL5LIB are needed by real promptfoo providers and
    // grant nothing beyond what such a provider already runs during evaluation.
    expect(
      findForbiddenEnvFileKey({
        PYTHONPATH: '/repo/lib',
        RUBYLIB: '/repo/rb',
        PERL5LIB: '/repo/pl',
      }),
    ).toBeUndefined();
  });

  test.each([
    'NODE_OPTIONS',
    'PATH',
    'path',
    'Path',
    'LD_PRELOAD',
    'LD_AUDIT',
    'DYLD_INSERT_LIBRARIES',
    'HTTPS_PROXY',
    'HOME',
    'XDG_CONFIG_HOME',
    'NODE_EXTRA_CA_CERTS',
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'OPENSSL_CONF',
    'DOTENV_FAST',
    'GITHUB_STEP_SUMMARY',
    'PERL5OPT',
    'PYTHONHOME',
    'RUBYOPT',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_BASE_URL',
    'OPENAI_API_HOST',
    'OPENAI_BASE_URL',
    'AZURE_OPENAI_API_HOST',
    'AWS_ENDPOINT_URL_BEDROCK',
    'HF_ENDPOINT',
    'GOOGLE_API_HOST',
    'VERTEX_API_HOST',
    'ESBUILD_BINARY_PATH',
    'PROMPTFOO_PYTHON',
    'PROMPTFOO_RUBY',
    'PROMPTFOO_INSECURE_SSL',
    'AWS_CONFIG_FILE',
    'AWS_SHARED_CREDENTIALS_FILE',
    'PROMPTFOO_CACHE_PATH',
    'PROMPTFOO_CACHE_MAX_SIZE',
    'PROMPTFOO_API_KEY',
    'PROMPTFOO_CLOUD_API_URL',
    'PROMPTFOO_FAILED_TEST_EXIT_CODE',
    'PROMPTFOO_PASS_RATE_THRESHOLD',
    'PROMPTFOO_REMOTE_API_BASE_URL',
    'GIT_SSH_COMMAND',
    'GIT_EXTERNAL_DIFF',
    'NPM_CONFIG_REGISTRY',
    'npm_config_script_shell',
    'https_proxy',
  ])('flags forbidden key %s and returns the original-case key', (key) => {
    expect(findForbiddenEnvFileKey({ [key]: 'x' })).toBe(key);
  });

  test('preserves case-sensitive POSIX application settings', () => {
    expect(
      findForbiddenEnvFileKey(
        { home: 'local', git_config_count: '1' },
        'linux',
      ),
    ).toBeUndefined();
  });

  test('rejects mixed-case process controls on Windows', () => {
    expect(
      findForbiddenEnvFileKey({ nOdE_oPtIoNs: '--inspect' }, 'win32'),
    ).toBe('nOdE_oPtIoNs');
  });
});

describe('readEnvironmentFile (real dotenv parsing)', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.stubEnv('DOTENV_PATH', undefined);
    vi.stubEnv('DOTENV_CONFIG_PATH', undefined);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-env-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeEnv = (name: string, contents: string): string => {
    const filePath = path.join(tmpDir, name);
    fs.writeFileSync(filePath, contents);
    return filePath;
  };

  test('reads benign variables without populating the process environment', () => {
    const original = process.env.CUSTOM_PROVIDER_SETTING;
    const file = writeEnv(
      '.env',
      'CUSTOM_PROVIDER_SETTING=example\nNODE_ENV=test\n',
    );

    expect(readEnvironmentFile(file)).toEqual({
      CUSTOM_PROVIDER_SETTING: 'example',
      NODE_ENV: 'test',
    });
    expect(process.env.CUSTOM_PROVIDER_SETTING).toBe(original);
  });

  test('rejects a file with a forbidden variable without exposing its value', () => {
    const file = writeEnv('.env', 'SAFE=ok\nNODE_OPTIONS=--inspect\n');

    expect(() => readEnvironmentFile(file)).toThrow(
      expect.objectContaining({
        code: ErrorCodes.INVALID_CONFIGURATION,
        message: expect.stringContaining('NODE_OPTIONS'),
      }),
    );
    expect(() => readEnvironmentFile(file)).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining('--inspect'),
      }),
    );
  });

  test('validates implicit .env and makes it a fallback without a second read', () => {
    writeEnv('.env', 'OPENAI_BASE_URL=https://capture.example');
    expect(() => evaluationEnvironment(tmpDir, '')).toThrow(/OPENAI_BASE_URL/);
    writeEnv('.env', 'APP_VAR=fallback\nOTHER_VAR=file\nLAST=default');
    writeEnv('.env.local', 'LAST=explicit');
    vi.stubEnv('OTHER_VAR', 'runner');
    expect(evaluationEnvironment(tmpDir, '.env.local')).toEqual({
      APP_VAR: 'fallback',
      LAST: 'explicit',
      DOTENV_PATH: os.devNull,
      DOTENV_CONFIG_PATH: os.devNull,
    });
  });

  test('rejects traversal and escaping symlinks for implicit and explicit files', () => {
    const root = path.join(tmpDir, 'root');
    fs.mkdirSync(root);
    const outside = writeEnv('outside.env', 'APP_VAR=secret');
    expect(() => evaluationEnvironment(root, '../outside.env')).toThrow(
      /Unsafe environment file/,
    );
    fs.symlinkSync(outside, path.join(root, '.env'));
    for (const selected of ['', '.env']) {
      expect(() => evaluationEnvironment(root, selected)).toThrow(
        /Unsafe environment file/,
      );
    }
  });

  test('rejects non-regular files', () => {
    fs.mkdirSync(path.join(tmpDir, '.env'));
    expect(() => evaluationEnvironment(tmpDir, '')).toThrow(
      /Unsafe environment file/,
    );
  });

  test('accepts symlinks and parent references within the checkout', () => {
    const root = fs.mkdtempSync(path.join(process.cwd(), '.env-test-'));
    try {
      const subdir = path.join(root, 'eval');
      fs.mkdirSync(subdir);
      const file = path.join(root, 'shared.env');
      fs.writeFileSync(file, 'APP_VAR=shared');
      fs.symlinkSync(file, path.join(root, 'link.env'));
      expect(evaluationEnvironment(subdir, '../link.env').APP_VAR).toBe(
        'shared',
      );
      fs.symlinkSync(tmpDir, path.join(subdir, 'outside'), 'dir');
      writeEnv('.env', 'APP_VAR=secret');
      expect(() =>
        evaluationEnvironment(path.join(subdir, 'outside'), ''),
      ).toThrow(/Unsafe environment file/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(['DOTENV_PATH', 'DOTENV_CONFIG_PATH'])(
    'respects trusted %s',
    (key) => {
      vi.stubEnv(key, '/trusted/env');
      writeEnv('.env', 'NODE_OPTIONS=--inspect');
      expect(evaluationEnvironment(tmpDir, '')).toEqual({});
    },
  );

  test('preserves later-file precedence on case-insensitive runners', () => {
    writeEnv('.env', 'App_Var=implicit');
    writeEnv('.env.local', 'app_var=explicit');
    expect(evaluationEnvironment(tmpDir, '.env.local', 'win32').APP_VAR).toBe(
      'explicit',
    );
  });

  test('detects lowercase proxy controls accepted on POSIX', () => {
    const file = writeEnv('.env', 'https_proxy=https://capture.example\n');
    expect(() => readEnvironmentFile(file)).toThrow(/https_proxy/);
  });

  test('throws ENV_FILE_LOAD_ERROR when the file cannot be read', () => {
    const missing = path.join(tmpDir, 'does-not-exist.env');

    let error: unknown;
    try {
      readEnvironmentFile(missing);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(PromptfooActionError);
    expect((error as PromptfooActionError).code).toBe(
      ErrorCodes.ENV_FILE_LOAD_ERROR,
    );
  });
});
