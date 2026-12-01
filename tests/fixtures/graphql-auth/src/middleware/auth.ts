export interface AuthContext {
  user: { id: string; role: string } | null;
}

export const auth = {
  api: {
    getSession: async (_opts: unknown) => ({ user: null }),
  },
};

export async function authenticateRequest(request: Request): Promise<AuthContext> {
  const session = await auth.api.getSession({ headers: request.headers });
  return { user: session?.user ?? null };
}

export function requireAuth<TArgs, TReturn>(
  resolver: (_parent: unknown, args: TArgs, context: AuthContext) => Promise<TReturn>,
) {
  return async (parent: unknown, args: TArgs, context: AuthContext) => {
    if (!context.user) throw new Error('UNAUTHENTICATED');
    return resolver(parent, args, context);
  };
}

export function requireRole<TArgs, TReturn>(roles: string[]) {
  return (resolver: (_parent: unknown, args: TArgs, context: AuthContext) => Promise<TReturn>) =>
    async (parent: unknown, args: TArgs, context: AuthContext) => {
      if (!context.user || !roles.includes(context.user.role)) throw new Error('FORBIDDEN');
      return resolver(parent, args, context);
    };
}
