import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeExports } from '../src/exporters/index.js';
import { generateInsomniaExport } from '../src/exporters/insomnia.js';
import { generatePostmanCollection } from '../src/exporters/postman.js';
import { generateOpenAPI } from '../src/generators/openapi.js';
import { scanProject } from '../src/scanner.js';
import type { ScanResult } from '../src/types.js';

const scan: ScanResult = {
  endpoints: [
    {
      path: '/api/users/:id',
      methods: ['GET'],
      fileType: 'rest',
      sourceFile: 'app/api/users/[id]/route.ts',
      router: 'app',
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
      name: 'user',
      arguments: [{ name: 'id', type: 'ID!', required: true }],
      variables: { id: 'id' },
      body: {
        query: 'query user($id: ID!) { user(id: $id) { id } }',
        variables: { id: 'id' },
      },
      sourceFile: 'schema.graphql',
    },
    {
      type: 'mutation',
      name: 'createUser',
      arguments: [{ name: 'name', type: 'String!', required: true }],
      variables: { name: 'string' },
      body: {
        query: 'mutation createUser($name: String!) { createUser(name: $name) { id } }',
        variables: { name: 'string' },
      },
      sourceFile: 'schema.graphql',
    },
  ],
  warnings: [],
};

const openapi = generateOpenAPI(scan, { baseUrl: 'http://localhost:3000' });

test('generatePostmanCollection groups REST and GraphQL by type by default', () => {
  const collection = generatePostmanCollection(openapi, { baseUrl: 'http://localhost:3000' });
  const restFolder = collection.item.find((item) => item.name === 'REST');
  const graphqlFolder = collection.item.find((item) => item.name === 'GraphQL');
  const queriesFolder = graphqlFolder?.item?.find((item) => item.name === 'Queries');
  const mutationsFolder = graphqlFolder?.item?.find((item) => item.name === 'Mutations');

  assert.equal(collection.info.schema, 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json');
  assert.equal(restFolder?.item?.[0].name, 'GET');
  assert.equal(queriesFolder?.item?.[0].name, 'user');
  assert.equal(mutationsFolder?.item?.[0].name, 'createUser');
});

test('generatePostmanCollection supports flat output with groupBy none', () => {
  const collection = generatePostmanCollection(openapi, {
    baseUrl: 'http://localhost:3000',
    groupBy: 'none',
  });

  assert.equal(collection.item.length, 4);
  assert.equal(collection.item.some((item) => item.name === 'GraphQL'), false);
  assert.equal(collection.item.some((item) => item.name === 'createUser'), true);
});

test('generateInsomniaExport creates request groups by type by default', () => {
  const insomnia = generateInsomniaExport(openapi, { baseUrl: 'http://localhost:3000' });
  const folders = insomnia.resources.filter((resource) => resource._type === 'request_group');
  const requests = insomnia.resources.filter((resource) => resource._type === 'request');

  assert.equal(insomnia._type, 'export');
  assert.equal(folders.some((folder) => folder.name === 'REST'), true);
  assert.equal(folders.some((folder) => folder.name === 'Queries'), true);
  assert.equal(folders.some((folder) => folder.name === 'Mutations'), true);
  assert.equal(requests.some((request) => request.name === 'createUser'), true);
});

test('generateInsomniaExport supports flat output with groupBy none', () => {
  const insomnia = generateInsomniaExport(openapi, {
    baseUrl: 'http://localhost:3000',
    groupBy: 'none',
  });
  const folders = insomnia.resources.filter((resource) => resource._type === 'request_group');
  const requests = insomnia.resources.filter((resource) => resource._type === 'request');

  assert.equal(folders.length, 0);
  assert.equal(requests.length, 4);
});

test('exporters define variables for auth and custom headers and include query/path params', () => {
  const withMeta: ScanResult = {
    endpoints: [
      {
        path: '/api/posts/:id',
        methods: ['GET'],
        fileType: 'rest',
        sourceFile: 'app/api/posts/[id]/route.ts',
        router: 'app',
        methodsMetadata: { GET: { headers: ['Authorization', 'X-Api-Key'], query: ['include'] } },
      },
    ],
    graphqlOperations: [],
    warnings: [],
  };
  const doc = generateOpenAPI(withMeta, { baseUrl: '{{baseUrl}}' });

  const postman = generatePostmanCollection(doc, { baseUrl: '{{baseUrl}}', groupBy: 'none' });
  const item = postman.item[0] as any;
  assert.equal(item.request.url.raw, '{{baseUrl}}/api/posts/:id');
  assert.deepEqual(item.request.url.query, [{ key: 'include', value: '', disabled: true }]);
  assert.deepEqual(item.request.url.variable, [{ key: 'id', value: '' }]);
  assert.deepEqual(postman.variable.map((v) => v.key), ['baseUrl', 'token', 'x-api-key']);

  const insomnia = generateInsomniaExport(doc, { baseUrl: '{{baseUrl}}', groupBy: 'none' });
  const request = (insomnia.resources as any[]).find((r) => r._type === 'request');
  const env = (insomnia.resources as any[]).find((r) => r._type === 'environment');
  assert.deepEqual(request.headers, [
    { name: 'Authorization', value: 'Bearer {{ _.token }}' },
    { name: 'X-Api-Key', value: '{{ _.x_api_key }}' },
  ]);
  assert.deepEqual(request.parameters, [{ name: 'include', value: '', disabled: true }]);
  assert.deepEqual(request.pathParameters, [{ name: 'id', value: '' }]);
  assert.deepEqual(Object.keys(env.data).sort(), ['baseUrl', 'token', 'x_api_key']);
});

test('writeExports falls back to subproject package.json for OpenAPI info when monorepo root lacks name/version', async () => {
  const cwd = path.resolve('tests/fixtures/monorepo-meta');
  const scanResult = await scanProject({ cwd });
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'routier-monorepo-meta-'));
  try {
    await writeExports(scanResult, {
      cwd,
      outDir,
      format: 'openapi',
      baseUrl: 'http://localhost:3000',
      groupBy: 'type',
      sort: 'alpha',
    });
    const openapi = JSON.parse(await readFile(path.join(outDir, 'routier-openapi.json'), 'utf-8'));
    assert.equal(openapi.info.title, 'orders-backend API');
    assert.equal(openapi.info.version, '2.4.1');
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('exporters emit auth headers only on protected GraphQL operations and preserve disabled optional auth', () => {
  const gqlAuthScan: ScanResult = {
    endpoints: [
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
        name: 'publicPing',
        arguments: [],
        variables: {},
        body: { query: 'query publicPing { publicPing }', variables: {} },
        sourceFile: 'schema.graphql',
      },
      {
        type: 'query',
        name: 'getSecret',
        arguments: [],
        variables: {},
        body: { query: 'query getSecret { getSecret }', variables: {} },
        sourceFile: 'schema.graphql',
        auth: { type: 'session', cookie: 'better-auth.session_token' },
      },
      {
        type: 'mutation',
        name: 'optionalOp',
        arguments: [],
        variables: {},
        body: { query: 'mutation optionalOp { optionalOp }', variables: {} },
        sourceFile: 'schema.graphql',
        auth: { type: 'bearer', optional: true },
      },
    ],
    warnings: [],
  };

  const doc = generateOpenAPI(gqlAuthScan, { baseUrl: '{{baseUrl}}' });
  const postman = generatePostmanCollection(doc, { baseUrl: '{{baseUrl}}', groupBy: 'none' });
  assert.deepEqual(postman.variable.map((v) => v.key), ['baseUrl', 'session', 'token']);

  const pmByName = new Map((postman.item as any[]).map((item) => [item.name, item]));
  assert.equal(pmByName.get('publicPing').request.header.some((h: any) => h.key === 'Cookie' || h.key === 'Authorization'), false);
  assert.deepEqual(pmByName.get('getSecret').request.header.find((h: any) => h.key === 'Cookie'), {
    key: 'Cookie',
    value: 'better-auth.session_token={{session}}',
    type: 'text',
  });
  assert.deepEqual(pmByName.get('optionalOp').request.header.find((h: any) => h.key === 'Authorization'), {
    key: 'Authorization',
    value: 'Bearer {{token}}',
    type: 'text',
    disabled: true,
  });

  const insomnia = generateInsomniaExport(doc, { baseUrl: '{{baseUrl}}', groupBy: 'none' });
  const env = (insomnia.resources as any[]).find((r) => r._type === 'environment');
  assert.deepEqual(Object.keys(env.data).sort(), ['baseUrl', 'session', 'token']);
  const insByName = new Map((insomnia.resources as any[]).filter((r) => r._type === 'request').map((r) => [r.name, r]));
  assert.equal(insByName.get('publicPing').headers.some((h: any) => h.name === 'Cookie' || h.name === 'Authorization'), false);
  assert.deepEqual(insByName.get('getSecret').headers.find((h: any) => h.name === 'Cookie'), {
    name: 'Cookie',
    value: 'better-auth.session_token={{ _.session }}',
  });
  assert.deepEqual(insByName.get('optionalOp').headers.find((h: any) => h.name === 'Authorization'), {
    name: 'Authorization',
    value: 'Bearer {{ _.token }}',
    disabled: true,
  });
});
