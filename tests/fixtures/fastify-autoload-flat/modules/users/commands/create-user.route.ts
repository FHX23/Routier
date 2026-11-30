import { Type } from '@sinclair/typebox';

const BaseInput = Type.Object({
  email: Type.String({ format: 'email' }),
});

const ExtraInput = Type.Object({
  role: Type.String(),
});

export default async function createUserRoute(fastify: any) {
  fastify.post(
    '/v1/users',
    {
      schema: {
        body: Type.Intersect([BaseInput, ExtraInput]),
      },
    },
    async () => ({ created: true }),
  );
}
