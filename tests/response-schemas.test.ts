import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  generateOpenAPI,
  generatePostmanCollection,
  parseOpenAPI,
  scanProject,
  type Endpoint,
  type HttpMethod,
} from '../src/index.js';

const fixture = path.resolve('tests/fixtures/response-schemas');

function meta(endpoints: Endpoint[], routePath: string, method: HttpMethod) {
  return endpoints.find((endpoint) => endpoint.path === routePath)?.methodsMetadata?.[method];
}

test('Fastify: infers response schemas from schema.response (2xx, 201, 400) and reply.code(204)', async () => {
  const scan = await scanProject({ cwd: fixture, framework: 'fastify' });

  const list = meta(scan.endpoints, '/items', 'GET');
  assert.equal(list?.responses?.[200]?.schema?.type, 'array');
  assert.deepEqual(
    Object.keys(list?.responses?.[200]?.schema?.items?.properties ?? {}).sort(),
    ['id', 'price', 'title'],
  );

  const create = meta(scan.endpoints, '/items', 'POST');
  assert.deepEqual(Object.keys(create?.responses?.[201]?.schema?.properties ?? {}).sort(), ['id', 'price', 'title']);
  assert.deepEqual(Object.keys(create?.responses?.[400]?.schema?.properties ?? {}), ['message']);

  const remove = meta(scan.endpoints, '/items/:id', 'DELETE');
  assert.ok(remove?.responses?.[204]);
  assert.equal(remove?.responses?.[204]?.schema, undefined);
});

test('NestJS: infers responses from return types, @Api*Response decorators and @HttpCode(204)', async () => {
  const scan = await scanProject({ cwd: fixture, framework: 'nestjs' });

  const list = meta(scan.endpoints, '/products', 'GET');
  assert.equal(list?.responses?.[200]?.schema?.type, 'array');
  assert.deepEqual(
    Object.keys(list?.responses?.[200]?.schema?.items?.properties ?? {}).sort(),
    ['id', 'inStock', 'name', 'price'],
  );

  const create = meta(scan.endpoints, '/products', 'POST');
  assert.equal(create?.responses?.[201]?.description, 'Product created');
  assert.deepEqual(Object.keys(create?.responses?.[201]?.schema?.properties ?? {}).sort(), ['id', 'inStock', 'name', 'price']);
  assert.deepEqual(Object.keys(create?.responses?.[400]?.schema?.properties ?? {}), ['reason']);

  const featured = meta(scan.endpoints, '/products/featured', 'GET');
  assert.equal(featured?.responses?.[200]?.schema?.type, 'array');
  assert.equal(featured?.responses?.[200]?.schema?.items?.properties?.id.format, 'uuid');

  const remove = meta(scan.endpoints, '/products/:id', 'DELETE');
  assert.ok(remove?.responses?.[204]);
  assert.equal(remove?.responses?.[204]?.schema, undefined);
});

test('Next.js: infers responses from NextResponse<T>, NextResponse.json status codes and 204 Response', async () => {
  const scan = await scanProject({ cwd: fixture, framework: 'next' });

  const get = meta(scan.endpoints, '/api/projects', 'GET');
  assert.equal(get?.responses?.[200]?.schema?.type, 'array');
  assert.deepEqual(
    Object.keys(get?.responses?.[200]?.schema?.items?.properties ?? {}).sort(),
    ['archived', 'id', 'name'],
  );

  const post = meta(scan.endpoints, '/api/projects', 'POST');
  assert.deepEqual(Object.keys(post?.responses?.[201]?.schema?.properties ?? {}).sort(), ['archived', 'id', 'name']);
  assert.deepEqual(Object.keys(post?.responses?.[400]?.schema?.properties ?? {}).sort(), ['code', 'error']);

  const del = meta(scan.endpoints, '/api/projects', 'DELETE');
  assert.ok(del?.responses?.[204]);
});

test('Express: infers responses from Response<T>, res.status(201).json(typed), literal objects and sendStatus(204)', async () => {
  const scan = await scanProject({ cwd: fixture, framework: 'express' });

  const list = meta(scan.endpoints, '/invoices', 'GET');
  assert.equal(list?.responses?.[200]?.schema?.type, 'array');
  assert.deepEqual(
    Object.keys(list?.responses?.[200]?.schema?.items?.properties ?? {}).sort(),
    ['invoiceNumber', 'paid', 'total'],
  );

  const create = meta(scan.endpoints, '/invoices', 'POST');
  assert.deepEqual(Object.keys(create?.responses?.[201]?.schema?.properties ?? {}).sort(), ['invoiceNumber', 'paid', 'total']);

  const health = meta(scan.endpoints, '/invoices/health', 'GET');
  assert.deepEqual(Object.keys(health?.responses?.[200]?.schema?.properties ?? {}).sort(), ['ok', 'service', 'uptime']);

  const remove = meta(scan.endpoints, '/invoices/:id', 'DELETE');
  assert.ok(remove?.responses?.[204]);
});

test('OpenAPI, parseOpenAPI and Postman preserve response schemas and examples end-to-end', async () => {
  const scan = await scanProject({ cwd: fixture, framework: 'fastify' });
  const openapi: any = generateOpenAPI(scan, { baseUrl: '{{baseUrl}}' });

  const postOp = openapi.paths['/items'].post;
  assert.equal(postOp.responses['201'].description, 'Created');
  assert.equal(postOp.responses['201'].content['application/json'].schema.properties.id.format, 'uuid');
  assert.equal(postOp.responses['201'].content['application/json'].example.id, '123e4567-e89b-12d3-a456-426614174000');
  assert.equal(postOp.responses['400'].description, 'Bad request');
  assert.equal(openapi.paths['/items/{id}'].delete.responses['204'].description, 'No content');
  assert.equal(openapi.paths['/items/{id}'].delete.responses['204'].content, undefined);

  const restored = parseOpenAPI(openapi);
  const restoredPost = meta(restored.endpoints, '/items', 'POST');
  assert.deepEqual(Object.keys(restoredPost?.responses?.[201]?.schema?.properties ?? {}).sort(), ['id', 'price', 'title']);
  assert.ok(meta(restored.endpoints, '/items/:id', 'DELETE')?.responses?.[204]);

  const postman: any = generatePostmanCollection(openapi, { baseUrl: '{{baseUrl}}', groupBy: 'none' });
  const postItem = postman.item.find((item: any) => item.name === 'POST /items');
  assert.equal(Array.isArray(postItem.response), true);
  assert.equal(postItem.response.some((resp: any) => resp.code === 201 && resp.body.includes('123e4567-e89b-12d3-a456-426614174000')), true);
});

test('OpenAPI emits optional bearer security without 401 and redirect status descriptions', async () => {
  const scan = await scanProject({ cwd: path.resolve('tests/fixtures/nest-batch4'), framework: 'nestjs' });
  const openapi: any = generateOpenAPI(scan, { baseUrl: 'http://localhost:3000' });

  const optOp = openapi.paths['/batch4/optional']?.get;
  assert.deepEqual(optOp.security, [{}, { bearerAuth: [] }]);
  assert.equal(optOp.responses['401'], undefined);

  assert.equal(openapi.paths['/batch4/redirect-see-other']?.get?.responses['303']?.description, 'See other');
  assert.equal(openapi.paths['/batch4/redirect-found']?.get?.responses['302']?.description, 'Found');
  assert.equal(openapi.paths['/batch4/redirect-moved']?.get?.responses['301']?.description, 'Moved permanently');
});
