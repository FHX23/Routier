import Fastify from 'fastify';

const fastify = Fastify();
fastify.delete(
  '/items',
  {
    schema: {
      body: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        required: ['reason'],
      },
    },
  },
  async () => ({ deleted: true }),
);
