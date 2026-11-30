import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { scanGraphQLSchema } from '../src/parsers/graphql/index.js';

test('scanGraphQLSchema extracts Query and Mutation operations using hybrid scanning and AST selection rules', async () => {
  const result = await scanGraphQLSchema({ cwd: path.resolve('tests/fixtures/next-app') });
  const names = result.operations.map((operation) => `${operation.type}:${operation.name}`).sort();

  // Debería incluir tanto operaciones de schema.graphql como de api/graphql/route.ts
  assert.deepEqual(names, [
    'mutation:createUser',
    'query:currentTime',
    'query:getPost',
    'query:health',
    'query:info',
    'query:user'
  ]);

  const userOp = result.operations.find((op) => op.name === 'user');
  const getPostOp = result.operations.find((op) => op.name === 'getPost');
  const currentTimeOp = result.operations.find((op) => op.name === 'currentTime');

  // Tipo objeto con campo ID -> selecciona { id }
  assert.equal(userOp?.body.query, 'query user($id: ID!) { user(id: $id) { id } }');

  // Tipo objeto sin ID -> selecciona el primer escalar disponible ({ title })
  assert.equal(getPostOp?.body.query, 'query getPost { getPost { title } }');

  // Tipo Custom Scalar (DateTime) -> sin bloque de selección
  assert.equal(currentTimeOp?.body.query, 'query currentTime { currentTime }');

  assert.deepEqual(result.warnings, []);
});

test('scanGraphQLSchema extracts static typeDefs from TypeScript files', async () => {
  const result = await scanGraphQLSchema({ cwd: path.resolve('tests/fixtures/graphql-ts') });
  const names = result.operations.map((operation) => `${operation.type}:${operation.name}`).sort();

  assert.deepEqual(names, ['mutation:ping', 'query:status']);
});

test('scanGraphQLSchema supports extend type, custom root types, enums and input objects', async () => {
  const result = await scanGraphQLSchema({ cwd: path.resolve('tests/fixtures/graphql-modular') });
  const names = result.operations.map((operation) => `${operation.type}:${operation.name}`).sort();

  assert.deepEqual(names, ['mutation:_empty', 'mutation:createUser', 'query:me', 'query:users']);

  const users = result.operations.find((op) => op.name === 'users');
  assert.deepEqual(users?.variables, { role: 'ADMIN', limit: 0 });
  assert.equal(users?.body.query, 'query users($role: Role, $limit: Int) { users(role: $role, limit: $limit) { id } }');

  const createUser = result.operations.find((op) => op.name === 'createUser');
  assert.deepEqual(createUser?.variables, {
    input: { email: 'user@example.com', role: 'ADMIN', tags: ['string'], profile: { age: 0 } },
  });
});

test('scanGraphQLSchema detects per-operation resolver auth (HOF wrappers and inline context checks)', async () => {
  const result = await scanGraphQLSchema({ cwd: path.resolve('tests/fixtures/graphql-auth') });
  const byName = new Map(result.operations.map((op) => [op.name, op]));

  assert.equal(byName.get('publicHealth')?.auth, undefined);
  assert.deepEqual(byName.get('getItem')?.auth, { type: 'session', cookie: 'better-auth.session_token' });
  assert.deepEqual(byName.get('createItem')?.auth, { type: 'session', cookie: 'better-auth.session_token' });
  assert.deepEqual(byName.get('deleteItem')?.auth, { type: 'bearer' });
});
