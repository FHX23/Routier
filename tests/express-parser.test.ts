import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { scanExpressRoutes } from '../src/parsers/express/index.js';

const fixture = path.resolve('tests/fixtures/express-app');

async function byPath() {
  const { endpoints } = await scanExpressRoutes({ cwd: fixture });
  return new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));
}

test('resolves mount prefixes across ESM, named and CommonJS router modules', async () => {
  const routes = await byPath();

  assert.deepEqual([...routes.keys()].sort(), [
    '/api/legacy/items',
    '/api/posts',
    '/api/posts/:id',
    '/api/users',
    '/api/users/:id',
    '/graphql',
    '/health',
  ]);
  assert.deepEqual(routes.get('/api/users')?.methods, ['GET', 'POST']);
  assert.deepEqual(routes.get('/api/users/:id')?.methods, ['GET', 'DELETE']);
  assert.equal(routes.get('/api/users')?.router, 'express');
  assert.equal(routes.get('/graphql')?.fileType, 'graphql');
});

test('ignores setting getters and client-side HTTP calls', async () => {
  const routes = await byPath();
  assert.equal(routes.has('env'), false);
  assert.equal([...routes.values()].some((endpoint) => endpoint.sourceFile.includes('client')), false);
});

test('infers auth from middlewares, headers, query params and Zod bodies from validators or handlers', async () => {
  const routes = await byPath();

  assert.deepEqual(routes.get('/api/users/:id')?.methodsMetadata?.DELETE?.headers, ['Authorization']);
  assert.equal(routes.get('/api/users/:id')?.methodsMetadata?.GET, undefined);
  assert.deepEqual(routes.get('/api/posts')?.methodsMetadata?.GET?.headers, ['Authorization', 'X-Api-Key']);
  assert.deepEqual(routes.get('/api/users')?.methodsMetadata?.GET?.query, ['page', 'limit']);

  const createBody = JSON.parse(routes.get('/api/users')!.methodsMetadata!.POST!.body!);
  assert.deepEqual(createBody, { email: 'user@example.com', name: 'string', admin: false });

  const patchBody = JSON.parse(routes.get('/api/posts/:id')!.methodsMetadata!.PATCH!.body!);
  assert.deepEqual(patchBody, { title: 'string', published: true });
});

test('resolves chained .use() mounts, chained route methods and inline chained Router()', async () => {
  const { endpoints } = await scanExpressRoutes({ cwd: path.resolve('tests/fixtures/express-chained') });
  const byRoute = new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));

  assert.deepEqual([...byRoute.keys()].sort(), [
    '/api/items',
    '/api/orders/:id',
    '/api/orders/bulk',
    '/inline/ping',
    '/inline/pong',
  ]);
  assert.deepEqual(byRoute.get('/api/items')?.methods, ['GET', 'POST']);
  assert.deepEqual(byRoute.get('/api/orders/bulk')?.methods, ['POST']);
  assert.deepEqual(byRoute.get('/api/orders/:id')?.methods, ['GET']);
  assert.deepEqual(byRoute.get('/inline/ping')?.methods, ['GET']);
  assert.deepEqual(byRoute.get('/inline/pong')?.methods, ['POST']);
});

test('isolates pre-handler req.body reads, detects wrapped/curried Multer & req.file/files, and handles Joi destructuring/generics/spreads', async () => {
  const { endpoints } = await scanExpressRoutes({ cwd: path.resolve('tests/fixtures/express-batch2') });
  const byRoute = new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));

  // Middleware isolation: ownershipGuard's req.body.orgId must NOT suppress or pollute controller's title
  const tasks = byRoute.get('/tasks')?.methodsMetadata?.POST;
  assert.deepEqual(Object.keys(tasks?.bodySchema?.properties ?? {}), ['title']);
  assert.equal(tasks?.bodySchema?.['x-validated'], undefined);

  // Wrapped uploadSingle('avatar')
  const avatars = byRoute.get('/avatars')?.methodsMetadata?.POST;
  assert.equal(avatars?.bodyContentType, 'multipart/form-data');
  assert.equal(avatars?.bodySchema?.properties?.avatar?.format, 'binary');

  // Curried uploadController(fakeUpload)
  const attachments = byRoute.get('/attachments')?.methodsMetadata?.POST;
  assert.equal(attachments?.bodyContentType, 'multipart/form-data');

  // Direct req.files access
  const direct = byRoute.get('/direct-file')?.methodsMetadata?.POST;
  assert.equal(direct?.bodyContentType, 'multipart/form-data');

  // Joi: const { body } = req + Joi.object<Record<string, unknown>> + .valid(...ALLOWED_KINDS)
  const joiBody = byRoute.get('/joi-destructured')?.methodsMetadata?.POST;
  assert.deepEqual(joiBody?.bodySchema?.properties?.kind?.enum, ['alpha', 'beta']);
  assert.equal(joiBody?.bodySchema?.properties?.count?.type, 'integer');

  // Joi: const { status, page } = req.query; listQuerySchema.validate({ status, page })
  const joiQuery = byRoute.get('/joi-query')?.methodsMetadata?.GET;
  assert.deepEqual(joiQuery?.query?.sort(), ['page', 'status']);
  assert.deepEqual(joiQuery?.querySchema?.properties?.status?.enum, ['alpha', 'beta']);
  assert.deepEqual(joiQuery?.querySchema?.required, ['status']);
});

test('detects express-session guards, Passport cookie-JWT strategies and expanded Express response patterns', async () => {
  const { endpoints } = await scanExpressRoutes({ cwd: path.resolve('tests/fixtures/express-batch4') });
  const byRoute = new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));

  const sessionProfile = byRoute.get('/session/profile')?.methodsMetadata?.GET;
  assert.deepEqual(sessionProfile?.auth, { type: 'session', cookie: 'connect.sid' });
  assert.ok(sessionProfile?.responses?.[200]);

  const cookieMe = byRoute.get('/cookie/me')?.methodsMetadata?.GET;
  assert.deepEqual(cookieMe?.auth, { type: 'session', cookie: 'auth_cookie' });
  assert.equal(cookieMe?.responses?.[200]?.schema?.type, 'string');

  const directSession = byRoute.get('/direct-session')?.methodsMetadata?.GET;
  assert.deepEqual(directSession?.auth, { type: 'session', cookie: 'connect.sid' });
  assert.ok(directSession?.responses?.[200]);

  const stream = byRoute.get('/stream')?.methodsMetadata?.GET;
  assert.ok(stream?.responses?.[200]);

  const helper = byRoute.get('/helper')?.methodsMetadata?.POST;
  assert.equal(helper?.responses?.[201]?.schema?.properties?.created?.type, 'boolean');

  const ternary = byRoute.get('/ternary')?.methodsMetadata?.GET;
  assert.ok(ternary?.responses?.[200]);
  assert.ok(ternary?.responses?.[503]);
});

test('terminates cleanly on circular enum imports without RangeError', async () => {
  const { endpoints } = await scanExpressRoutes({ cwd: path.resolve('tests/fixtures/enum-cycle') });
  const status = endpoints.find((endpoint) => endpoint.path === '/status');
  assert.ok(status);
  assert.deepEqual(status.methods, ['POST']);
  assert.ok(status.methodsMetadata?.POST?.responses?.[200]);
});

test('preserves session auth across subsequent bearer middleware, handles $-safe strategy args, and ignores session.destroy/assignment guards', async () => {
  const { endpoints } = await scanExpressRoutes({ cwd: path.resolve('tests/fixtures/express-auth-edge') });
  const byRoute = new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));

  const settings = byRoute.get('/admin/settings')?.methodsMetadata?.GET;
  assert.deepEqual(settings?.auth, { type: 'session', cookie: 'connect.sid' });

  const audit = byRoute.get('/parent/child/audit')?.methodsMetadata?.GET;
  assert.deepEqual(audit?.auth, { type: 'session', cookie: 'connect.sid' });

  const logout = byRoute.get('/logout')?.methodsMetadata?.POST;
  assert.equal(logout?.auth, undefined);

  const loginDollar = byRoute.get('/login-dollar')?.methodsMetadata?.POST;
  assert.equal(loginDollar?.auth, undefined);

  const cookieDollar = byRoute.get('/cookie-dollar')?.methodsMetadata?.GET;
  assert.deepEqual(cookieDollar?.auth, { type: 'session', cookie: 'sid_cookie' });
});

test('infers body schema from Mongoose model definitions when req.body is passed directly', async () => {
  const { endpoints } = await scanExpressRoutes({ cwd: path.resolve('tests/fixtures/express-mongoose') });
  const post = endpoints.find((endpoint) => endpoint.path === '/articles')?.methodsMetadata?.POST;
  assert.ok(post?.bodySchema?.properties);
  assert.equal(post.bodySchema.properties.title?.type, 'string');
  assert.equal(post.bodySchema.properties.views?.type, 'number');
  assert.deepEqual(post.bodySchema.properties.status?.enum, ['draft', 'published']);
  assert.equal(post.bodySchema.properties.tags?.type, 'array');
  assert.equal(post.bodySchema.properties.tags?.items?.type, 'string');
  assert.equal(post.bodySchema.properties.published?.type, 'boolean');
  assert.deepEqual(post.bodySchema.required, ['title']);

  const put = endpoints.find((endpoint) => endpoint.path === '/articles/:id')?.methodsMetadata?.PUT;
  assert.equal(put?.bodySchema?.properties?.title?.type, 'string');
});
