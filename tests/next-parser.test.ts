import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { scanNextRoutes } from '../src/parsers/next/index.js';

const fixture = path.resolve('tests/fixtures/next-app');

test('scanNextRoutes detects app and pages router endpoints', async () => {
  const routes = await scanNextRoutes({ cwd: fixture });
  const byPath = new Map(routes.map((route) => [route.path, route]));

  assert.equal(byPath.get('/api/graphql')?.fileType, 'graphql');
  assert.deepEqual(byPath.get('/api/graphql')?.methods, ['POST']);
  assert.deepEqual(byPath.get('/api/users/:id')?.methods, ['GET', 'DELETE']);
  assert.deepEqual(byPath.get('/api/files/:slug')?.methods, ['POST']);
  assert.deepEqual(byPath.get('/api/docs/:path')?.methods, ['GET']);
  assert.deepEqual(byPath.get('/api/comments')?.methods, ['GET', 'POST']);
  assert.deepEqual(byPath.get('/api/legacy/:id')?.methods, ['GET', 'POST']);
  assert.equal(byPath.get('/api/legacy/:id')?.router, 'pages');

  // Pruebas añadidas para inferencia y exclusión de falsos positivos
  assert.equal(byPath.get('/api/graphql-logs')?.fileType, 'rest');
  assert.deepEqual(byPath.get('/api/specific')?.methods.sort(), ['DELETE', 'PATCH', 'PUT'].sort());
  assert.equal(byPath.get('/api/specific')?.router, 'pages');
});

test('scanNextRoutes discovers route.tsx, ignores Astro APIRoute files and scopes Pages Router query per method', async () => {
  const astroRoutes = await scanNextRoutes({ cwd: path.resolve('tests/fixtures/astro-app') });
  assert.equal(astroRoutes.length, 0);

  const routes = await scanNextRoutes({ cwd: path.resolve('tests/fixtures/next-batch1') });
  const byPath = new Map(routes.map((route) => [route.path, route]));

  assert.deepEqual(byPath.get('/api/widget')?.methods, ['GET']);
  assert.equal(byPath.has('/api/astro-style'), false);

  const scoped = byPath.get('/api/scoped');
  assert.deepEqual(scoped?.methods.sort(), ['DELETE', 'GET', 'POST']);
  assert.deepEqual(scoped?.methodsMetadata?.GET?.query, ['filter']);
  assert.equal(scoped?.methodsMetadata?.POST?.query, undefined);
  assert.deepEqual(scoped?.methodsMetadata?.DELETE?.query, ['force']);
  assert.deepEqual(scoped?.methodsMetadata?.POST?.headers, ['Authorization']);
});

test('scanNextRoutes handles formData primitive casts and Zod v4 nullish, 2-arg enum/union, nested generics and imported constants', async () => {
  const routes = await scanNextRoutes({ cwd: path.resolve('tests/fixtures/next-batch2') });
  const byPath = new Map(routes.map((route) => [route.path, route]));

  const upload = byPath.get('/api/upload')?.methodsMetadata?.POST;
  assert.equal(upload?.bodyContentType, 'multipart/form-data');
  assert.equal(upload?.bodySchema?.properties?.avatar?.format, 'binary');
  assert.equal(upload?.bodySchema?.properties?.imageUrl?.format, undefined);
  assert.equal(upload?.bodySchema?.properties?.imageUrl?.type, 'string');
  assert.equal(upload?.bodySchema?.properties?.uploadSize?.format, undefined);
  assert.equal(upload?.bodySchema?.properties?.photoTitle?.format, undefined);

  const zodV4 = byPath.get('/api/zod-v4')?.methodsMetadata?.POST;
  const props = zodV4?.bodySchema?.properties;
  assert.equal(props?.title?.minLength, 3);
  assert.equal(props?.title?.maxLength, 40);
  assert.equal(props?.nickname?.nullable, true);
  assert.equal(zodV4?.bodySchema?.required?.includes('nickname'), false);
  assert.deepEqual(props?.state?.enum, ['open', 'closed']);
  assert.equal(props?.code?.anyOf?.length, 2);
  assert.ok(props?.meta);
});

test('scanNextRoutes detects Payload CMS session auth, 200 NextResponse.json/new NextResponse, ternary status and response wrappers', async () => {
  const routes = await scanNextRoutes({ cwd: path.resolve('tests/fixtures/next-batch4') });
  const orders = routes.find((r) => r.path === '/api/orders');
  assert.ok(orders);

  const get = orders.methodsMetadata?.GET;
  assert.deepEqual(get?.auth, { type: 'session', cookie: 'payload-token' });
  assert.ok(get?.responses?.[200]);

  const post = orders.methodsMetadata?.POST;
  assert.ok(post?.responses?.[200]);
  assert.ok(post?.responses?.[422]);
  assert.ok(post?.responses?.[503]);
  assert.equal(post?.responses?.[200]?.schema?.properties?.at?.format, 'date-time');
});

test('scanNextRoutes binds omitted default parameters in response helper wrappers', async () => {
  const routes = await scanNextRoutes({ cwd: path.resolve('tests/fixtures/helper-defaults') });
  const items = routes.find((r) => r.path === '/api/items');
  assert.ok(items);

  const post = items.methodsMetadata?.POST;
  assert.ok(post?.responses?.[400]);
  assert.ok(post?.responses?.[201]);
  assert.equal(post?.responses?.[400]?.schema?.properties?.error?.type, 'string');
});

test('scanNextRoutes isolates switch(method) helper calls, handles negative method guards, 2-arg Zod wrappers, searchParams Object.fromEntries and middleware globs', async () => {
  const routes = await scanNextRoutes({ cwd: path.resolve('tests/fixtures/next-pages-patterns') });
  const byPath = new Map(routes.map((r) => [r.path, r]));

  const inv = byPath.get('/api/invitations/:slug');
  assert.ok(inv);
  assert.deepEqual(inv.methods.sort(), ['GET', 'POST', 'PUT']);
  // Glob allowlist /api/invitations/* disables middleware auth requirement
  assert.equal(inv.methodsMetadata?.GET?.auth, undefined);
  assert.deepEqual(inv.methodsMetadata?.GET?.query, ['filter']);
  assert.equal(inv.methodsMetadata?.GET?.body, undefined);

  assert.equal(inv.methodsMetadata?.POST?.bodySchema?.properties?.email?.format, 'email');
  assert.equal(inv.methodsMetadata?.POST?.query, undefined);

  assert.deepEqual(inv.methodsMetadata?.PUT?.query, ['inviteToken']);
  assert.equal(inv.methodsMetadata?.PUT?.bodySchema?.properties?.accept?.type, 'boolean');

  const health = byPath.get('/api/protected/health');
  assert.deepEqual(health?.methods, ['GET']);
  assert.equal(health?.methodsMetadata?.GET?.auth?.type, 'session');

  const card = byPath.get('/api/card')?.methodsMetadata?.GET;
  assert.deepEqual(card?.query?.sort(), ['theme', 'title']);
  assert.equal(card?.querySchema?.properties?.title?.type, 'string');
});

test('scanNextRoutes extracts direct proxy/middleware endpoints, fixes multi-segment ** globs, rewrite allowlists, inverse getToken checks, verb-named Pages defaults and 1-hop delegation', async () => {
  const routes = await scanNextRoutes({ cwd: path.resolve('tests/fixtures/next-middleware-proxy') });
  const byPath = new Map(routes.map((r) => [r.path, r]));

  // Direct endpoints defined inside proxy.ts (pre-auth and post-auth), excluding error-only guards (/api/blocked)
  assert.equal(byPath.has('/api/blocked'), false);
  const ping = byPath.get('/ping');
  assert.deepEqual(ping?.methods, ['GET']);
  assert.equal(ping?.methodsMetadata?.GET?.auth, undefined);
  assert.ok(ping?.methodsMetadata?.GET?.responses?.[200]);

  const health = byPath.get('/api/health');
  assert.deepEqual(health?.methods, ['GET']);
  assert.equal(health?.methodsMetadata?.GET?.auth, undefined);
  assert.equal(health?.methodsMetadata?.GET?.responses?.[200]?.schema?.properties?.ok?.type, 'boolean');

  const internalStatus = byPath.get('/api/internal-status');
  assert.deepEqual(internalStatus?.methods, ['GET']);
  assert.equal(internalStatus?.methodsMetadata?.GET?.auth?.type, 'session');

  // Inverse getToken check (if (token) redirect) + /api/auth allowlist -> no sessionAuth
  assert.equal(byPath.get('/api/auth/guest')?.methodsMetadata?.GET?.auth, undefined);

  // Multi-segment ** glob (/api/auth/**) -> no sessionAuth on nested /api/auth/sso/callback
  assert.equal(byPath.get('/api/auth/sso/callback')?.methodsMetadata?.POST?.auth, undefined);

  // Protected route not in allowlist inherits proxy session auth
  assert.equal(byPath.get('/api/models')?.methodsMetadata?.GET?.auth?.type, 'session');

  // next.config rewrites (/.well-known/cert.pem -> /api/well-known/cert.pem) inherit /.well-known/* allowlist
  assert.equal(byPath.get('/api/well-known/cert.pem')?.methodsMetadata?.GET?.auth, undefined);

  // 1-hop Pages Router handler delegation preserves target methods and body inference
  const alias = byPath.get('/api/legacy/alias');
  assert.deepEqual(alias?.methods, ['POST']);
  assert.ok('token' in (alias?.methodsMetadata?.POST?.bodySchema?.properties ?? {}));

  // Pages Router default function named POST infers POST only
  const payment = byPath.get('/api/hooks/payment');
  assert.deepEqual(payment?.methods, ['POST']);
  assert.deepEqual(payment?.methodsMetadata?.POST?.headers, ['x-webhook-signature']);
});
