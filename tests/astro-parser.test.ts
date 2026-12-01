import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  detectFrameworks,
  generateInsomniaExport,
  generateOpenAPI,
  generatePostmanCollection,
  parseOpenAPI,
  scanProject,
} from '../src/index.js';

const astroFull = path.resolve('tests/fixtures/astro-full');

test('detectFrameworks and scanProject discover Astro APIRoute endpoints, auth, imperative TS bodies and responses', async () => {
  assert.deepEqual(await detectFrameworks(astroFull), ['astro']);

  const scan = await scanProject({ cwd: astroFull });
  const byPath = new Map(scan.endpoints.map((endpoint) => [endpoint.path, endpoint]));

  assert.deepEqual([...byPath.keys()].sort(), ['/api/docs/:slug', '/api/items', '/api/items/:id']);

  const items = byPath.get('/api/items')!;
  assert.equal(items.router, 'astro');
  assert.deepEqual(items.methods.sort(), ['GET', 'POST']);

  // GET: query params + response helper 200
  const getMeta = items.methodsMetadata?.GET;
  assert.deepEqual(getMeta?.query, ['search', 'limit']);
  assert.ok(getMeta?.responses?.[200]);

  // POST: Supabase SSR cookie auth + imperative ValidationResult<ItemInput> body + response helpers
  const postMeta = items.methodsMetadata?.POST;
  assert.deepEqual(postMeta?.auth, { type: 'session', cookie: 'sb-access-token' });
  assert.equal(postMeta?.bodyContentType, 'application/json');
  assert.equal(postMeta?.bodySchema?.properties?.name?.type, 'string');
  assert.deepEqual(postMeta?.bodySchema?.properties?.priority?.enum, ['low', 'medium', 'high']);
  assert.equal(postMeta?.bodySchema?.properties?.tags?.type, 'array');
  assert.equal(postMeta?.bodySchema?.properties?.steps?.type, 'array');
  assert.equal(postMeta?.bodySchema?.properties?.steps?.items?.properties?.order?.type, 'number');
  assert.ok(postMeta?.responses?.[201]);
  assert.ok(postMeta?.responses?.[400]);
  assert.ok(postMeta?.responses?.[401]);
  assert.ok(postMeta?.responses?.[422]);

  // DELETE /api/items/:id: direct cookies.get('portal_session') + 401 + 204
  const itemById = byPath.get('/api/items/:id')!;
  assert.deepEqual(itemById.methods.sort(), ['DELETE', 'GET']);
  assert.deepEqual(itemById.methodsMetadata?.DELETE?.auth, { type: 'session', cookie: 'portal_session' });
  assert.ok(itemById.methodsMetadata?.DELETE?.responses?.[204]);
  assert.ok(itemById.methodsMetadata?.DELETE?.responses?.[401]);

  // ALL /api/docs/:slug: splits GET and POST branches
  const docs = byPath.get('/api/docs/:slug')!;
  assert.deepEqual(docs.methods.sort(), ['GET', 'POST']);
  assert.ok('title' in (docs.methodsMetadata?.POST?.bodySchema?.properties ?? {}));
});

test('Astro endpoints roundtrip cleanly through OpenAPI, Postman and Insomnia without internal marks', async () => {
  const scan = await scanProject({ cwd: astroFull });
  const openapi = generateOpenAPI(scan, { baseUrl: 'http://localhost:4321' });
  const serialized = JSON.stringify(openapi);
  assert.equal(serialized.includes('x-validated'), false);
  assert.equal(serialized.includes('x-date-object'), false);

  const restored = parseOpenAPI(openapi);
  assert.equal(restored.endpoints.length, 3);

  const postman = generatePostmanCollection(openapi, { baseUrl: 'http://localhost:4321' });
  const insomnia = generateInsomniaExport(openapi, { baseUrl: 'http://localhost:4321' });
  assert.ok(postman.item.length > 0);
  assert.ok(insomnia.resources.length > 2);
});

test('scanProject supports Astro v2 lowercase handlers (get, post, del) and context.request.json()', async () => {
  const astroV2 = path.resolve('tests/fixtures/astro-v2');
  assert.deepEqual(await detectFrameworks(astroV2), ['astro']);

  const scan = await scanProject({ cwd: astroV2 });
  const byPath = new Map(scan.endpoints.map((endpoint) => [endpoint.path, endpoint]));

  assert.deepEqual([...byPath.keys()].sort(), ['/api/generate', '/api/status']);

  const generate = byPath.get('/api/generate')!;
  assert.deepEqual(generate.methods, ['POST']);
  const postMeta = generate.methodsMetadata?.POST;
  assert.equal(postMeta?.bodyContentType, 'application/json');
  assert.ok('prompt' in (postMeta?.bodySchema?.properties ?? {}));
  assert.ok('temperature' in (postMeta?.bodySchema?.properties ?? {}));
  assert.deepEqual(postMeta?.headers, ['x-api-key']);
  assert.ok(postMeta?.responses?.[200]);
  assert.ok(postMeta?.responses?.[400]);

  const status = byPath.get('/api/status')!;
  assert.deepEqual(status.methods.sort(), ['DELETE', 'GET']);
  assert.deepEqual(status.methodsMetadata?.GET?.query, ['verbose']);
  assert.ok(status.methodsMetadata?.DELETE?.responses?.[204]);
});
