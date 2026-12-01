import { requireAuth, requireRole, type AuthContext } from '../middleware/auth';

export const itemResolvers = {
  Query: {
    publicHealth: async () => 'ok',
    getItem: requireAuth<{ id: string }, { id: string; name: string }>(async (_parent, { id }) => {
      return { id, name: 'Sample' };
    }),
  },
  Mutation: {
    createItem: requireRole<{ name: string }, { id: string; name: string }>(['ADMIN'])(
      async (_parent, { name }) => {
        return { id: '1', name };
      },
    ),
    deleteItem: async (_parent: unknown, _args: { id: string }, context: AuthContext) => {
      if (!context.user) throw new Error('Unauthorized');
      return true;
    },
  },
};
