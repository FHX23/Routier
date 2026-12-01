import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { scanNestRoutes } from '../src/parsers/nestjs/index.js';

const fixture = path.resolve('tests/fixtures/nest-app');

async function byPath() {
  const { endpoints } = await scanNestRoutes({ cwd: fixture });
  return new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));
}

test('combines global prefix, URI versioning, controller and method paths', async () => {
  const routes = await byPath();

  assert.deepEqual([...routes.keys()].sort(), [
    '/api/health',
    '/api/v1/auth/login',
    '/api/v1/users',
    '/api/v1/users/:id',
    '/api/v2/users/:id',
  ]);
  assert.deepEqual(routes.get('/api/v1/users')?.methods, ['GET', 'POST']);
  assert.deepEqual(routes.get('/api/v1/users/:id')?.methods, ['GET', 'DELETE']);
  assert.deepEqual(routes.get('/api/v2/users/:id')?.methods, ['PATCH']);
  assert.equal(routes.get('/api/health')?.router, 'nestjs');
});

test('applies class guards unless the method is @Public()', async () => {
  const routes = await byPath();
  const users = routes.get('/api/v1/users')?.methodsMetadata;

  assert.equal(users?.GET?.headers, undefined);
  assert.deepEqual(users?.POST?.headers, ['Authorization', 'x-request-id']);
  assert.deepEqual(routes.get('/api/v1/users/:id')?.methodsMetadata?.DELETE?.headers, ['Authorization']);
});

test('reads @Query() params and class-validator DTOs, including nested DTOs and PartialType', async () => {
  const routes = await byPath();

  assert.deepEqual(routes.get('/api/v1/users')?.methodsMetadata?.GET?.query, ['page', 'search', 'sort']);

  const create = routes.get('/api/v1/users')!.methodsMetadata!.POST!;
  assert.deepEqual(JSON.parse(create.body!), {
    email: 'user@example.com',
    name: 'string',
    age: 10,
    role: 'admin',
    address: { city: 'string' },
    tags: ['string'],
  });
  assert.deepEqual(create.bodySchema?.required, ['email', 'name', 'role', 'address', 'tags']);

  const update = routes.get('/api/v2/users/:id')!.methodsMetadata!.PATCH!;
  assert.equal(update.bodySchema?.required, undefined);
});

test('uses Zod schemas passed to ZodValidationPipe', async () => {
  const routes = await byPath();
  const login = routes.get('/api/v1/auth/login')!.methodsMetadata!.POST!;
  assert.deepEqual(JSON.parse(login.body!), { email: 'user@example.com', password: 'Passw0rd!123' });
});

test('resolves ConfigService.get(key, defaultValue) for setGlobalPrefix', async () => {
  const { endpoints } = await scanNestRoutes({ cwd: path.resolve('tests/fixtures/nest-config-prefix') });
  assert.deepEqual(endpoints.map((e) => e.path), ['/api/v1/tasks']);
});

test('supports Prisma schema enums, numeric underscores, @IsIn, @ArrayMaxSize, { each: true }, @IsHexadecimal, @Equals, @ApiProperty, applyDecorators and typed inline @Query()', async () => {
  const { endpoints } = await scanNestRoutes({ cwd: path.resolve('tests/fixtures/nest-batch3') });
  const route = endpoints.find((e) => e.path === '/batch3');
  assert.ok(route);

  const post = route.methodsMetadata?.POST;
  assert.deepEqual(post?.auth, { type: 'bearer' });
  const props = post?.bodySchema?.properties;
  assert.equal(props?.budget?.maximum, 10000000);
  assert.deepEqual(props?.priority?.enum, ['LOW', 'MEDIUM', 'HIGH']);
  assert.deepEqual(props?.channel?.enum, ['web', 'mobile']);
  assert.deepEqual(props?.kind?.enum, ['alpha', 'beta']);
  assert.equal(props?.tagIds?.maxItems, 2);
  assert.equal(props?.tagIds?.items?.format, 'uuid');
  assert.deepEqual(props?.channels?.items?.enum, ['web', 'mobile']);
  assert.equal(props?.channels?.items?.minLength, 3);
  assert.equal(props?.objectId?.pattern, '^[0-9a-fA-F]+$');
  assert.deepEqual(props?.apiVersion?.enum, ['v1']);
  assert.equal(props?.scheduledAt?.format, 'date-time');
  assert.equal(props?.contactEmail?.format, 'email');
  assert.equal(props?.contactEmail?.example, 'contact@example.org');
  assert.equal(props?.note?.example, 'note-1');
  assert.equal(post?.bodySchema?.required?.includes('note'), false);
  assert.deepEqual(props?.state?.enum, ['draft', 'published']);

  const exampleBody = JSON.parse(post!.body!);
  assert.match(exampleBody.objectId, /^[0-9a-fA-F]{24}$/);
  assert.equal(exampleBody.contactEmail, 'contact@example.org');
  assert.equal(exampleBody.note, 'note-1');

  const get = route.methodsMetadata?.GET;
  assert.deepEqual(get?.query, ['limit', 'active', 'page', 'search']);
  assert.equal(get?.querySchema?.properties?.limit?.type, 'integer');
  assert.equal(get?.querySchema?.properties?.active?.type, 'boolean');
  assert.equal(get?.querySchema?.properties?.page?.type, 'number');
  assert.equal(get?.querySchema?.properties?.search?.type, 'string');
});

test('supports OptionalJwtAuthGuard as optional bearer security and redirect HttpStatus codes', async () => {
  const { endpoints } = await scanNestRoutes({ cwd: path.resolve('tests/fixtures/nest-batch4') });
  const byRoute = new Map(endpoints.map((e) => [e.path, e]));

  const opt = byRoute.get('/batch4/optional')?.methodsMetadata?.GET;
  assert.deepEqual(opt?.auth, { type: 'bearer', optional: true });

  assert.ok(byRoute.get('/batch4/redirect-see-other')?.methodsMetadata?.GET?.responses?.[303]);
  assert.ok(byRoute.get('/batch4/redirect-found')?.methodsMetadata?.GET?.responses?.[302]);
  assert.ok(byRoute.get('/batch4/redirect-moved')?.methodsMetadata?.GET?.responses?.[301]);
});

test('reconciles date-only @ApiProperty examples with @IsDateString() to format date', async () => {
  const { endpoints } = await scanNestRoutes({ cwd: path.resolve('tests/fixtures/nest-batch3') });
  const route = endpoints.find((e) => e.path === '/batch3');
  assert.ok(route);

  const post = route.methodsMetadata?.POST;
  const props = post?.bodySchema?.properties;
  assert.equal(props?.startDate?.format, 'date');
  assert.equal(props?.endDate?.format, 'date');
  assert.equal(props?.publishedAt?.format, 'date-time');
  assert.equal(props?.scheduledAt?.format, 'date-time');

  const exampleBody = JSON.parse(post!.body!);
  assert.equal(exampleBody.startDate, '2024-05-20');
  assert.equal(exampleBody.endDate, '2024-06-15');
  assert.equal(exampleBody.publishedAt, '2024-05-20T10:30:00Z');
});

test('resolves OptionalJwtAuthGuard with ApiBearerAuth, Prisma const-array enums, and service return types', async () => {
  const { endpoints } = await scanNestRoutes({ cwd: path.resolve('tests/fixtures/nest-residuals') });
  const byRoute = new Map(endpoints.map((e) => [e.path, e]));

  const list = byRoute.get('/items')?.methodsMetadata?.GET;
  assert.equal(list?.responses?.[200]?.schema?.properties?.total?.type, 'number');
  assert.equal(list?.responses?.[200]?.schema?.properties?.items?.type, 'array');
  assert.equal(list?.responses?.[200]?.schema?.properties?.items?.items?.properties?.title?.type, 'string');

  const detail = byRoute.get('/items/:id')?.methodsMetadata?.GET;
  assert.deepEqual(detail?.auth, { type: 'bearer', optional: true });
  assert.equal(detail?.responses?.[200]?.schema?.properties?.count?.type, 'number');

  const patchState = byRoute.get('/items/:id/state')?.methodsMetadata?.PATCH;
  assert.deepEqual(patchState?.bodySchema?.properties?.state?.enum, ['DRAFT', 'ACTIVE']);
  assert.equal(patchState?.bodySchema?.properties?.state?.type, 'string');
});
