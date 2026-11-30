import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import * as publicApi from '../src/index.js';
import type { ScanResult } from '../src/types.js';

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

function makeBaseScan(): ScanResult {
  return {
    endpoints: [
      {
        path: '/api/users/:id',
        methods: ['GET', 'DELETE'],
        fileType: 'rest',
        sourceFile: 'app/api/users/[id]/route.ts',
        router: 'app',
        methodsMetadata: {
          GET: {
            query: ['include'],
            querySchema: { type: 'object', properties: { include: { type: 'string' } } },
            responses: {
              200: {
                schema: {
                  type: 'object',
                  required: ['id', 'email'],
                  properties: {
                    id: { type: 'string' },
                    email: { type: 'string', format: 'email' },
                  },
                },
              },
            },
          },
          DELETE: {
            auth: { type: 'bearer' },
            headers: ['Authorization'],
            responses: { 204: {} },
          },
        },
      },
      {
        path: '/api/orders',
        methods: ['POST'],
        fileType: 'rest',
        sourceFile: 'app/api/orders/route.ts',
        router: 'app',
        methodsMetadata: {
          POST: {
            bodyContentType: 'application/json',
            bodySchema: {
              type: 'object',
              required: ['currency', 'amount'],
              properties: {
                currency: { type: 'string', enum: ['USD', 'CLP'] },
                amount: { type: 'number' },
              },
            },
            body: JSON.stringify({ currency: 'USD', amount: 10 }),
          },
        },
      },
      {
        path: '/api/graphql',
        methods: ['POST'],
        fileType: 'graphql',
        sourceFile: 'app/api/graphql/route.ts',
        router: 'app',
      },
    ],
    graphqlOperations: [
      {
        type: 'query',
        name: 'order',
        arguments: [{ name: 'id', type: 'ID!', required: true }],
        variables: { id: 'id' },
        body: { query: 'query order($id: ID!) { order(id: $id) { id } }', variables: { id: 'id' } },
        sourceFile: 'schema.graphql',
      },
      {
        type: 'mutation',
        name: 'cancelOrder',
        arguments: [{ name: 'id', type: 'ID!', required: true }],
        variables: { id: 'id' },
        body: { query: 'mutation cancelOrder($id: ID!) { cancelOrder(id: $id) { id } }', variables: { id: 'id' } },
        sourceFile: 'schema.graphql',
      },
    ],
    warnings: [],
  };
}

test('diffOpenAPI reports no changes for identical specs and ignores path param renames', () => {
  const diffOpenAPI = (publicApi as any).diffOpenAPI;
  const formatDiffMarkdown = (publicApi as any).formatDiffMarkdown;
  assert.equal(typeof diffOpenAPI, 'function');
  assert.equal(typeof formatDiffMarkdown, 'function');

  const base = publicApi.generateOpenAPI(makeBaseScan(), { baseUrl: '{{baseUrl}}' });
  const renamedScan = makeBaseScan();
  renamedScan.endpoints[0].path = '/api/users/:userId';
  const head = publicApi.generateOpenAPI(renamedScan, { baseUrl: '{{baseUrl}}' });

  const diff = diffOpenAPI(base, head);
  assert.equal(diff.hasChanges, false);
  assert.equal(diff.hasBreakingChanges, false);
  assert.equal(diff.changes.length, 0);
  assert.match(formatDiffMarkdown(diff), /No API contract changes detected/i);
});

test('diffOpenAPI classifies breaking vs non-breaking changes across endpoints, auth, bodies, responses and GraphQL', () => {
  const diffOpenAPI = (publicApi as any).diffOpenAPI;
  const formatDiffMarkdown = (publicApi as any).formatDiffMarkdown;

  const base = publicApi.generateOpenAPI(makeBaseScan(), { baseUrl: '{{baseUrl}}' });

  const headScan = makeBaseScan();
  // 1. Eliminar DELETE /api/users/:id (breaking) y agregar campo opcional + quitar campo en respuesta 200 de GET (non-breaking + breaking)
  headScan.endpoints[0].methods = ['GET'];
  delete headScan.endpoints[0].methodsMetadata!.DELETE;
  headScan.endpoints[0].methodsMetadata!.GET!.auth = { type: 'bearer' }; // ahora exige auth (breaking)
  headScan.endpoints[0].methodsMetadata!.GET!.query = ['include', 'status', 'cursor'];
  headScan.endpoints[0].methodsMetadata!.GET!.querySchema = {
    type: 'object',
    required: ['status'], // nuevo query param obligatorio (breaking)
    properties: {
      include: { type: 'string' },
      status: { type: 'string' },
      cursor: { type: 'string' }, // nuevo query param opcional (non-breaking)
    },
  };
  headScan.endpoints[0].methodsMetadata!.GET!.responses = {
    200: {
      schema: {
        type: 'object',
        required: ['id', 'avatarUrl'],
        properties: {
          id: { type: 'string' },
          // `email` fue eliminado de la respuesta 200 (breaking)
          avatarUrl: { type: 'string' }, // nuevo campo en respuesta 200 (non-breaking)
        },
      },
    },
  };

  // 2. POST /api/orders: ampliar enum currency con EUR (non-breaking), agregar taxId obligatorio (breaking) y note opcional (non-breaking)
  headScan.endpoints[1].methodsMetadata!.POST!.bodySchema = {
    type: 'object',
    required: ['currency', 'amount', 'taxId'],
    properties: {
      currency: { type: 'string', enum: ['USD', 'CLP', 'EUR'] },
      amount: { type: 'number' },
      taxId: { type: 'string' },
      note: { type: 'string' },
    },
  };

  // 3. Nuevo endpoint GET /api/health (non-breaking)
  headScan.endpoints.push({
    path: '/api/health',
    methods: ['GET'],
    fileType: 'rest',
    sourceFile: 'app/api/health/route.ts',
    router: 'app',
  });

  // 4. GraphQL: eliminar mutation cancelOrder (breaking), agregar argumento obligatorio a order (breaking), agregar query orders (non-breaking)
  headScan.graphqlOperations = [
    {
      type: 'query',
      name: 'order',
      arguments: [
        { name: 'id', type: 'ID!', required: true },
        { name: 'tenantId', type: 'ID!', required: true },
      ],
      variables: { id: 'id', tenantId: 'id' },
      body: { query: 'query order($id: ID!, $tenantId: ID!) { order(id: $id, tenantId: $tenantId) { id } }', variables: { id: 'id', tenantId: 'id' } },
      sourceFile: 'schema.graphql',
    },
    {
      type: 'query',
      name: 'orders',
      arguments: [],
      variables: {},
      body: { query: 'query orders { orders { id } }', variables: {} },
      sourceFile: 'schema.graphql',
    },
  ];

  const head = publicApi.generateOpenAPI(headScan, { baseUrl: '{{baseUrl}}' });
  const diff = diffOpenAPI(base, head);

  assert.equal(diff.hasChanges, true);
  assert.equal(diff.hasBreakingChanges, true);

  const breakingKinds = diff.changes.filter((c: any) => c.severity === 'breaking').map((c: any) => c.kind);
  const nonBreakingKinds = diff.changes.filter((c: any) => c.severity === 'non-breaking').map((c: any) => c.kind);

  assert.equal(breakingKinds.includes('endpoint-removed'), true);
  assert.equal(breakingKinds.includes('auth-changed'), true);
  assert.equal(breakingKinds.includes('query-param-added'), true);
  assert.equal(breakingKinds.includes('response-field-removed'), true);
  assert.equal(breakingKinds.includes('request-field-added'), true);
  assert.equal(breakingKinds.includes('graphql-operation-removed'), true);
  assert.equal(breakingKinds.includes('graphql-argument-changed'), true);

  assert.equal(nonBreakingKinds.includes('endpoint-added'), true);
  assert.equal(nonBreakingKinds.includes('query-param-added'), true);
  assert.equal(nonBreakingKinds.includes('response-field-added'), true);
  assert.equal(nonBreakingKinds.includes('request-field-added'), true);
  assert.equal(nonBreakingKinds.includes('request-field-changed'), true);
  assert.equal(nonBreakingKinds.includes('graphql-operation-added'), true);

  const md = formatDiffMarkdown(diff);
  assert.match(md, /### Breaking Changes/);
  assert.match(md, /### Non-Breaking Changes/);
});

test('CLI routier diff supports --base/--head, --format markdown/json, --fail-on-breaking and --fail-on-changes', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'routier-diff-cli-'));
  try {
    const baseSpec = publicApi.generateOpenAPI(makeBaseScan(), { baseUrl: '{{baseUrl}}' });
    const nonBreakingScan = makeBaseScan();
    nonBreakingScan.endpoints.push({
      path: '/api/ping',
      methods: ['GET'],
      fileType: 'rest',
      sourceFile: 'app/api/ping/route.ts',
      router: 'app',
    });
    const nonBreakingSpec = publicApi.generateOpenAPI(nonBreakingScan, { baseUrl: '{{baseUrl}}' });

    const breakingScan = makeBaseScan();
    breakingScan.endpoints = breakingScan.endpoints.filter((e) => e.path !== '/api/orders');
    const breakingSpec = publicApi.generateOpenAPI(breakingScan, { baseUrl: '{{baseUrl}}' });

    const basePath = path.join(tempDir, 'base.json');
    const nonBreakingPath = path.join(tempDir, 'non-breaking.json');
    const breakingPath = path.join(tempDir, 'breaking.json');
    await writeFile(basePath, JSON.stringify(baseSpec, null, 2), 'utf-8');
    await writeFile(nonBreakingPath, JSON.stringify(nonBreakingSpec, null, 2), 'utf-8');
    await writeFile(breakingPath, JSON.stringify(breakingSpec, null, 2), 'utf-8');

    // Solo cambios non-breaking: --fail-on-breaking pasa (0), pero --fail-on-changes falla (1).
    const okNonBreaking = await runCli(['diff', '--base', basePath, '--head', nonBreakingPath, '--format', 'markdown', '--fail-on-breaking']);
    assert.equal(okNonBreaking.code, 0);
    assert.match(okNonBreaking.stdout, /### Non-Breaking Changes/);

    const failDrift = await runCli(['diff', '--base', basePath, '--head', nonBreakingPath, '--fail-on-changes']);
    assert.notEqual(failDrift.code, 0);

    // Con cambios breaking: --fail-on-breaking falla (1) y --json devuelve el objeto estructurado.
    const failBreaking = await runCli(['diff', '--base', basePath, '--head', breakingPath, '--json', '--fail-on-breaking']);
    assert.notEqual(failBreaking.code, 0);
    const jsonOut = JSON.parse(failBreaking.stdout);
    assert.equal(jsonOut.hasBreakingChanges, true);

    // Escaneo en vivo de un proyecto contra su propio routier-openapi.json exportado -> 0 cambios.
    const exportDir = path.join(tempDir, 'exports');
    const exportRun = await runCli(['export', '--cwd', 'tests/fixtures/express-app', '--format', 'openapi', '--out', exportDir, '--no-interactive']);
    assert.equal(exportRun.code, 0);
    const liveDiff = await runCli([
      'diff',
      '--cwd', 'tests/fixtures/express-app',
      '--base', path.join(exportDir, 'routier-openapi.json'),
      '--fail-on-changes',
    ]);
    assert.equal(liveDiff.code, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('diffOpenAPI detects per-operation GraphQL auth changes as breaking when auth becomes required', () => {
  const diffOpenAPI = (publicApi as any).diffOpenAPI;
  const baseScan = makeBaseScan();
  const headScan = makeBaseScan();
  headScan.graphqlOperations[0].auth = { type: 'bearer' };

  const diff = diffOpenAPI(
    publicApi.generateOpenAPI(baseScan, { baseUrl: '{{baseUrl}}' }),
    publicApi.generateOpenAPI(headScan, { baseUrl: '{{baseUrl}}' }),
  );
  assert.equal(diff.hasBreakingChanges, true);
  assert.equal(
    diff.changes.some((c: any) => c.kind === 'auth-changed' && c.severity === 'breaking' && c.target === 'query order'),
    true,
  );
});
