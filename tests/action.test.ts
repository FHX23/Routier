import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { generateOpenAPI, scanProject } from '../src/index.js';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve('.');
const runnerScript = path.resolve('.github/action/run.mjs');

async function runAction(envOverrides: Record<string, string>) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [runnerScript], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GITHUB_ACTION_PATH: repoRoot,
        INPUT_VERSION: 'local',
        ...envOverrides,
      },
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

function parseGithubOutputs(raw: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq !== -1) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
}

test('action.yml defines composite action inputs, outputs and branding', async () => {
  const raw = await readFile(path.resolve('action.yml'), 'utf-8');
  assert.match(raw, /name:\s*['"]?Routier/i);
  const desc = /^description:\s*['"]?([^'"\r\n]+)/m.exec(raw)?.[1]?.trim() ?? '';
  assert.ok(desc.length > 0 && desc.length < 125, `GitHub Marketplace requires description < 125 chars, got ${desc.length}`);
  assert.match(raw, /using:\s*['"]?composite['"]?/);
  assert.match(raw, /fail-on-breaking:/);
  assert.match(raw, /comment-on-pr:/);
  assert.match(raw, /has-breaking-changes:/);
});

test('GitHub Action runner exports collections, computes diff, writes step summary and upserts PR comment', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'routier-action-test-'));
  const projectDir = path.join(tempDir, 'project');
  await cp(path.resolve('tests/fixtures/express-app'), projectDir, { recursive: true });

  // Crear un baseline con un endpoint extra (`DELETE /api/legacy/obsolete`) para provocar un cambio breaking real.
  const currentScan = await scanProject({ cwd: projectDir, framework: 'express' });
  const baselineScan = structuredClone(currentScan);
  baselineScan.endpoints.push({
    path: '/api/legacy/obsolete',
    methods: ['DELETE'],
    fileType: 'rest',
    sourceFile: 'src/routes/legacy.js',
    router: 'express',
  });
  const baselineOpenAPI = generateOpenAPI(baselineScan, { baseUrl: '{{baseUrl}}' });
  const exportsDir = path.join(projectDir, 'routier-exports');
  await writeFile(path.join(tempDir, 'baseline.json'), JSON.stringify(baselineOpenAPI, null, 2), 'utf-8');

  const summaryFile = path.join(tempDir, 'step_summary.md');
  const outputFile = path.join(tempDir, 'github_output.txt');
  const eventFile = path.join(tempDir, 'event.json');
  await writeFile(summaryFile, '', 'utf-8');
  await writeFile(outputFile, '', 'utf-8');
  await writeFile(eventFile, JSON.stringify({ pull_request: { number: 42 } }), 'utf-8');

  // Servidor HTTP local simulando la API REST de GitHub Issues/PR Comments.
  const requests: { method: string; url: string; body: any }[] = [];
  let storedComments: { id: number; body: string }[] = [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const parsedBody = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '', body: parsedBody });
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && req.url?.startsWith('/repos/acme/demo/issues/42/comments')) {
        res.end(JSON.stringify(storedComments));
        return;
      }
      if (req.method === 'POST' && req.url === '/repos/acme/demo/issues/42/comments') {
        const created = { id: 9001, body: parsedBody.body };
        storedComments.push(created);
        res.statusCode = 201;
        res.end(JSON.stringify(created));
        return;
      }
      if (req.method === 'PATCH' && req.url === '/repos/acme/demo/issues/comments/9001') {
        storedComments = [{ id: 9001, body: parsedBody.body }];
        res.end(JSON.stringify(storedComments[0]));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not found' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const apiUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1ª ejecución: crea las colecciones, escribe el summary, crea el comentario en el PR y pasa (fail-on-breaking=false).
    const firstRun = await runAction({
      INPUT_CWD: projectDir,
      INPUT_FRAMEWORK: 'express',
      INPUT_FORMAT: 'all',
      INPUT_BASE_OPENAPI: path.join(tempDir, 'baseline.json'),
      INPUT_COMMENT_ON_PR: 'true',
      INPUT_GITHUB_TOKEN: 'test-token',
      INPUT_FAIL_ON_BREAKING: 'false',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_REPOSITORY: 'acme/demo',
      GITHUB_API_URL: apiUrl,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_OUTPUT: outputFile,
    });
    assert.equal(firstRun.code, 0, firstRun.stderr);

    const outputs = parseGithubOutputs(await readFile(outputFile, 'utf-8'));
    assert.equal(outputs['has-changes'], 'true');
    assert.equal(outputs['has-breaking-changes'], 'true');
    assert.equal(Number(outputs['breaking-count']) >= 1, true);
    assert.ok(outputs['openapi-file'].endsWith('routier-openapi.json'));

    const summary = await readFile(summaryFile, 'utf-8');
    assert.match(summary, /## Routier API Diff/);
    assert.match(summary, /DELETE \/api\/legacy\/obsolete/);

    // Verificar que las 3 colecciones fueron generadas en routier-exports
    await readFile(path.join(exportsDir, 'routier-openapi.json'), 'utf-8');
    await readFile(path.join(exportsDir, 'routier-postman.json'), 'utf-8');
    await readFile(path.join(exportsDir, 'routier-insomnia.json'), 'utf-8');

    // Verificar que se hizo POST del comentario con el marcador oculto
    assert.equal(requests.some((r) => r.method === 'POST' && r.url === '/repos/acme/demo/issues/42/comments'), true);
    assert.match(storedComments[0].body, /<!-- routier-api-diff -->/);

    // 2ª ejecución con fail-on-breaking=true: actualiza el comentario existente (PATCH, sin duplicar) y sale con código 1.
    const secondRun = await runAction({
      INPUT_CWD: projectDir,
      INPUT_FRAMEWORK: 'express',
      INPUT_FORMAT: 'openapi',
      INPUT_BASE_OPENAPI: path.join(tempDir, 'baseline.json'),
      INPUT_COMMENT_ON_PR: 'true',
      INPUT_GITHUB_TOKEN: 'test-token',
      INPUT_FAIL_ON_BREAKING: 'true',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_REPOSITORY: 'acme/demo',
      GITHUB_API_URL: apiUrl,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_OUTPUT: outputFile,
    });
    assert.notEqual(secondRun.code, 0);
    assert.equal(requests.some((r) => r.method === 'PATCH' && r.url === '/repos/acme/demo/issues/comments/9001'), true);
    assert.equal(storedComments.length, 1);
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
