import Fastify from 'fastify';
import { Type } from '@sinclair/typebox';

const fastify = Fastify();

const ItemSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
  title: Type.String(),
  price: Type.Number({ minimum: 1 }),
});

const ErrorSchema = {
  type: 'object',
  required: ['message'],
  properties: {
    message: { type: 'string' },
  },
} as const;

fastify.get('/items', {
  schema: {
    response: {
      '2xx': Type.Array(ItemSchema),
    },
  },
}, async () => []);

fastify.post('/items', {
  schema: {
    body: Type.Object({ title: Type.String(), price: Type.Number() }),
    response: {
      201: ItemSchema,
      400: ErrorSchema,
    },
  },
}, async (_request, reply) => reply.code(201).send({}));

fastify.delete('/items/:id', async (_request, reply) => {
  return reply.code(204).send();
});

export default fastify;
