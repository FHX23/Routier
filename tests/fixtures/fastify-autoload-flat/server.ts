import path from 'node:path';
import AutoLoad from '@fastify/autoload';
import UnderPressure from '@fastify/under-pressure';
import mercurius from 'mercurius';

export async function buildApp(fastify: any) {
  await fastify.register(mercurius, {
    schema: 'type Query { ping: String }',
  });

  await fastify.register(AutoLoad, {
    dir: path.join(__dirname, 'modules'),
    dirNameRoutePrefix: false,
    options: { prefix: '/api' },
  });

  await fastify.register(UnderPressure, {
    exposeStatusRoute: {
      url: '/health',
    },
  });
}
