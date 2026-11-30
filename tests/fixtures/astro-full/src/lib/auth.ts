import { createServerClient } from '@supabase/ssr';

export interface AuthContext {
  cookies: { get: (name: string) => { value: string } | undefined; set: (...args: unknown[]) => void };
  request: Request;
}

export function createSessionClient({ cookies, request }: AuthContext) {
  return createServerClient('https://example.supabase.co', 'anon-key', {
    cookies: {
      getAll: () => [],
      setAll: () => {},
    },
  });
}

export async function getAdminSession(ctx: AuthContext) {
  const client = createSessionClient(ctx);
  const { data } = await client.auth.getUser();
  return data.user ?? null;
}
