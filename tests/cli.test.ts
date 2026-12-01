import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cliPath = path.resolve('src/cli.ts');

async function runCli(args: string[]) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
      cwd: path.resolve('.'),
    });
    return { code: 0, stdout, stderr };
  } catch (error: any) {
    return {
      code: error.code ?? 1,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
    };
  }
}

test('CLI prints version and supports scan --json cleanly', async () => {
  const pkg = JSON.parse(await readFile(path.resolve('package.json'), 'utf-8'));
  const versionRun = await runCli(['--version']);
  assert.equal(versionRun.code, 0);
  assert.equal(versionRun.stdout.trim(), pkg.version);

  const scanRun = await runCli(['scan', '--cwd', 'tests/fixtures/next-app', '--json']);
  assert.equal(scanRun.code, 0);
  const parsed = JSON.parse(scanRun.stdout);
  assert.equal(Array.isArray(parsed.endpoints), true);
  assert.equal(parsed.endpoints.length > 0, true);
});

test('CLI warns when exporting an empty project and fails on invalid routier.json', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'routier-cli-test-'));
  try {
    const emptyExport = await runCli(['export', '--cwd', tempDir, '--format', 'openapi', '--no-interactive']);
    assert.equal(emptyExport.code, 0);
    assert.match(emptyExport.stdout + emptyExport.stderr, /No REST endpoints or GraphQL operations were found/i);

    await writeFile(path.join(tempDir, 'routier.json'), JSON.stringify({ framework: 'unknown-fw' }), 'utf-8');
    const badConfig = await runCli(['scan', '--cwd', tempDir, '--no-interactive']);
    assert.notEqual(badConfig.code, 0);
    assert.match(badConfig.stdout + badConfig.stderr, /Invalid --framework/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
