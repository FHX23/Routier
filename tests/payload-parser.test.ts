import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  generateInsomniaExport,
  generateOpenAPI,
  generatePostmanCollection,
  scanProject,
} from '../src/index.js';

const fixture = path.resolve('tests/fixtures/next-payload');

test('scanProject synthesizes Payload CMS collection, upload, auth and global REST routes without overwriting explicit routes', async () => {
  const scan = await scanProject({ cwd: fixture });
  const byPath = new Map(scan.endpoints.map((endpoint) => [endpoint.path, endpoint]));

  // Explicit route GET /api/articles wins over synthesized GET /api/articles, while POST is synthesized
  const articles = byPath.get('/api/articles')!;
  assert.ok(articles);
  assert.deepEqual(articles.methods.sort(), ['GET', 'POST']);
  assert.equal(articles.methodsMetadata?.GET?.auth, undefined);
  assert.equal(articles.methodsMetadata?.GET?.responses?.[200]?.schema?.properties?.custom?.type, 'boolean');

  const postArticle = articles.methodsMetadata?.POST;
  assert.deepEqual(postArticle?.auth, { type: 'session', cookie: 'payload-token' });
  const props = postArticle?.bodySchema?.properties;
  assert.equal(props?.title?.type, 'string');
  assert.equal(props?.email?.format, 'email');
  assert.equal(props?.views?.minimum, 0);
  assert.equal(props?.views?.maximum, 1000);
  assert.equal(props?.published?.type, 'boolean');
  assert.equal(props?.publishedAt?.format, 'date-time');
  assert.deepEqual(props?.status?.enum, ['draft', 'published']);
  assert.equal(props?.categories?.type, 'array');
  assert.equal(props?.seo?.properties?.metaTitle?.type, 'string');
  assert.equal(props?.items?.type, 'array');
  assert.equal(props?.items?.items?.properties?.label?.type, 'string');
  assert.equal(props?.authorName?.type, 'string');
  assert.equal(props?.notes?.type, 'string');
  assert.deepEqual(postArticle?.bodySchema?.required?.sort(), ['body', 'status', 'title']);

  // Single-item CRUD on /api/articles/:id
  const articleById = byPath.get('/api/articles/:id')!;
  assert.deepEqual(articleById.methods.sort(), ['DELETE', 'GET', 'PATCH']);
  assert.equal(articleById.methodsMetadata?.GET?.auth, undefined);
  assert.deepEqual(articleById.methodsMetadata?.PATCH?.auth, { type: 'session', cookie: 'payload-token' });
  assert.deepEqual(articleById.methodsMetadata?.DELETE?.auth, { type: 'session', cookie: 'payload-token' });

  // Upload collection /api/media uses multipart/form-data on POST
  const mediaPost = byPath.get('/api/media')?.methodsMetadata?.POST;
  assert.equal(mediaPost?.bodyContentType, 'multipart/form-data');
  assert.equal(mediaPost?.bodySchema?.properties?.file?.format, 'binary');
  assert.equal(mediaPost?.bodySchema?.properties?.alt?.type, 'string');

  // Auth collection /api/users synthesizes login, logout, me, refresh-token
  assert.deepEqual(byPath.get('/api/users/login')?.methods, ['POST']);
  assert.equal(byPath.get('/api/users/login')?.methodsMetadata?.POST?.bodySchema?.properties?.email?.format, 'email');
  assert.deepEqual(byPath.get('/api/users/logout')?.methods, ['POST']);
  assert.deepEqual(byPath.get('/api/users/me')?.methods, ['GET']);
  assert.deepEqual(byPath.get('/api/users/me')?.methodsMetadata?.GET?.auth, { type: 'session', cookie: 'payload-token' });
  assert.deepEqual(byPath.get('/api/users/refresh-token')?.methods, ['POST']);

  // Global /api/globals/site-config
  const siteConfig = byPath.get('/api/globals/site-config')!;
  assert.deepEqual(siteConfig.methods.sort(), ['GET', 'POST']);
  assert.equal(siteConfig.methodsMetadata?.GET?.auth, undefined);
  assert.deepEqual(siteConfig.methodsMetadata?.POST?.auth, { type: 'session', cookie: 'payload-token' });
  assert.equal(siteConfig.methodsMetadata?.POST?.bodySchema?.properties?.siteName?.type, 'string');

  // OpenAPI, Postman, and Insomnia export cleanly without internal marks
  const openapi = generateOpenAPI(scan, { baseUrl: 'http://localhost:3000' });
  const serialized = JSON.stringify(openapi);
  assert.equal(serialized.includes('x-validated'), false);
  assert.equal(serialized.includes('x-date-object'), false);

  const postman = generatePostmanCollection(openapi, { baseUrl: 'http://localhost:3000' });
  const insomnia = generateInsomniaExport(openapi, { baseUrl: 'http://localhost:3000' });
  assert.ok(postman.item.length > 0);
  assert.ok(insomnia.resources.length > 2);
});

test('scanProject discovers nested src/payload/payload.config.ts and synthesizes custom top-level and collection endpoints', async () => {
  const scan = await scanProject({ cwd: path.resolve('tests/fixtures/next-payload-nested') });
  const byPath = new Map(scan.endpoints.map((endpoint) => [endpoint.path, endpoint]));

  assert.ok(byPath.get('/api/posts'));
  assert.ok(byPath.get('/api/posts/:id'));
  assert.ok(byPath.get('/api/globals/site-settings'));
  assert.deepEqual(byPath.get('/api/posts/publish')?.methods, ['POST']);
  assert.deepEqual(byPath.get('/api/checkout-intent')?.methods, ['POST']);
  assert.deepEqual(byPath.get('/api/catalog')?.methods, ['GET']);
});
