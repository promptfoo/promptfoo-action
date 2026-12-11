import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as core from '@actions/core';
import * as exec from '@actions/exec';
import { expect, test, vi } from 'vitest';
import { run } from '../src/main';

test('loads later env files over earlier files and the runner environment', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'promptfoo-action-env-'));
  const inputs: Record<string, string> = {
    'github-token': 'test-token',
    'working-directory': path.relative(process.cwd(), directory),
    'env-files': '.env, .env.local',
    config: 'eval.yaml',
    'cache-path': 'cache',
    'anthropic-api-key': 'input-key',
  };
  vi.mocked(core.getInput).mockImplementation((name) => inputs[name] || '');
  vi.stubEnv('PROMPTFOO_ENV_PRECEDENCE_TEST', 'runner');
  vi.stubEnv('OPENAI_API_KEY', undefined);
  vi.stubEnv('DOTENV_FAST', 'true');
  vi.stubEnv('PROMPTFOO_TEST_MULTILINE', undefined);
  vi.mocked(exec.exec).mockImplementationOnce(
    async (_, args = [], options = {}) => {
      const settings = JSON.parse(String(options.input));
      expect(settings.PROMPTFOO_ENV_PRECEDENCE_TEST).toBe('second');
      expect(settings.PROMPTFOO_TEST_MULTILINE).toBe('line one\nline two');
      expect(settings.ANTHROPIC_API_KEY).toBeUndefined();
      expect(options.env?.ANTHROPIC_API_KEY).toBe('input-key');
      expect(options.env?.PROMPTFOO_ENV_PRECEDENCE_TEST).toBe('runner');
      expect(options.env?.OPENAI_API_KEY).toBeUndefined();
      writeFileSync(
        args[args.indexOf('-o') + 1],
        JSON.stringify({ results: { stats: { successes: 1, failures: 0 } } }),
      );
      return 0;
    },
  );
  try {
    writeFileSync(
      path.join(directory, '.env'),
      'PROMPTFOO_ENV_PRECEDENCE_TEST=first\n',
    );
    writeFileSync(
      path.join(directory, '.env.local'),
      'PROMPTFOO_TEST_MULTILINE=\n\n"line one\nline two"\n' +
        'PROMPTFOO_ENV_PRECEDENCE_TEST=second\nOPENAI_API_KEY=dotenv-test-key\nANTHROPIC_API_KEY=file-key\n',
    );
    writeFileSync(
      path.join(directory, 'eval.yaml'),
      'prompts: [unchanged.txt]\n',
    );
    await run();
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(exec.exec).toHaveBeenCalledOnce();
    expect(process.env.PROMPTFOO_ENV_PRECEDENCE_TEST).toBe('runner');
    expect(core.setSecret).toHaveBeenCalledWith('dotenv-test-key');
    expect(process.env.PROMPTFOO_TEST_MULTILINE).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});
