import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import path from 'node:path';
import * as publicApi from '../src/index.js';
import type { Endpoint, HttpMethod } from '../src/types.js';

const fixture = path.resolve('tests/fixtures/validation-libs');

function meta(endpoints: Endpoint[], routePath: string, method: HttpMethod) {
  return endpoints.find((endpoint) => endpoint.path === routePath)?.methodsMetadata?.[method];
}

test('resolves tsconfig paths (with extends and JSONC) and interprets Yup schemas in Express and Next.js', async () => {
  const expressResult = await publicApi.scanProject({ cwd: fixture, framework: 'express' });
  const postOrder = meta(expressResult.endpoints, '/orders', 'POST');
  assert.ok(postOrder, 'expected POST /orders metadata');
  assert.deepEqual(
    Object.keys(postOrder.bodySchema?.properties ?? {}).sort(),
    ['coupon', 'currency', 'customerEmail', 'quantity', 'referenceCode'],
  );
  // En Yup los campos son opcionales salvo `.required()`
  assert.deepEqual(postOrder.bodySchema?.required?.sort(), ['customerEmail', 'quantity', 'referenceCode']);
  const example = JSON.parse(postOrder.body!);
  assert.equal(example.customerEmail, 'user@example.com');
  assert.equal(example.quantity >= 1 && example.quantity <= 50, true);
  assert.equal(example.currency, 'USD');
  assert.match(example.referenceCode, /^[A-Z]{3}-\d{4}$/);

  const getOrders = meta(expressResult.endpoints, '/orders', 'GET');
  assert.deepEqual(getOrders?.query, ['status', 'page']);
  assert.deepEqual(getOrders?.querySchema?.required, ['status']);
  assert.deepEqual(getOrders?.querySchema?.properties?.status.enum, ['pending', 'paid']);

  const nextResult = await publicApi.scanProject({ cwd: fixture, framework: 'next' });
  const nextValidate = meta(nextResult.endpoints, '/api/orders', 'POST');
  assert.deepEqual(nextValidate?.bodySchema?.required?.sort(), ['customerEmail', 'quantity', 'referenceCode']);

  const nextInferType = meta(nextResult.endpoints, '/api/orders', 'PUT');
  assert.deepEqual(
    Object.keys(nextInferType?.bodySchema?.properties ?? {}).sort(),
    ['coupon', 'currency', 'customerEmail', 'quantity', 'referenceCode'],
  );
});

test('interprets Valibot schemas (v.pipe, named imports, v.parse and v.InferInput)', async () => {
  const nextResult = await publicApi.scanProject({ cwd: fixture, framework: 'next' });
  const postWebhook = meta(nextResult.endpoints, '/api/webhooks', 'POST');
  assert.ok(postWebhook, 'expected POST /api/webhooks metadata');
  assert.deepEqual(
    Object.keys(postWebhook.bodySchema?.properties ?? {}).sort(),
    ['active', 'callbackUrl', 'events', 'secret'],
  );
  assert.deepEqual(postWebhook.bodySchema?.required?.sort(), ['callbackUrl', 'events']);
  const example = JSON.parse(postWebhook.body!);
  assert.equal(example.callbackUrl, 'https://example.com');
  assert.deepEqual(example.events, ['order.created']);
  assert.equal(example.active, true);

  const patchWebhook = meta(nextResult.endpoints, '/api/webhooks', 'PATCH');
  assert.deepEqual(patchWebhook?.bodySchema?.required?.sort(), ['callbackUrl', 'events']);

  const expressResult = await publicApi.scanProject({ cwd: fixture, framework: 'express' });
  const getWebhooks = meta(expressResult.endpoints, '/webhooks', 'GET');
  assert.deepEqual(getWebhooks?.query, ['event', 'limit']);
  assert.deepEqual(getWebhooks?.querySchema?.required, ['event']);
  assert.equal(getWebhooks?.querySchema?.properties?.limit.minimum, 1);
  assert.equal(getWebhooks?.querySchema?.properties?.limit.maximum, 100);
});

test('GraphQL scanner ignores commented SDL and test files, and emits warnings in English', async () => {
  const result = await publicApi.scanGraphQLSchema({ cwd: fixture });
  const names = result.operations.map((op) => `${op.type}:${op.name}`);
  assert.deepEqual(names, ['query:activeServiceStatus']);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /dynamic GraphQL schema/i);
});

test('public library API exports all framework adapters, config helpers and schema.json', async () => {
  assert.equal(typeof publicApi.scanExpressRoutes, 'function');
  assert.equal(typeof publicApi.scanFastifyRoutes, 'function');
  assert.equal(typeof publicApi.scanNestRoutes, 'function');
  assert.equal(typeof publicApi.resolveConfig, 'function');
  assert.equal(typeof publicApi.validateConfig, 'function');

  const rawSchema = await readFile(path.resolve('schema.json'), 'utf-8');
  const schema = JSON.parse(rawSchema);
  assert.equal(schema.type, 'object');
  assert.ok(schema.properties.framework);
  assert.ok(schema.properties.format);
  assert.ok(schema.properties.$schema);
});
