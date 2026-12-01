import type { APIRoute } from 'astro';

export const GET: APIRoute = async ({ url }) => {
  const q = url.searchParams.get('q');
  return new Response(JSON.stringify({ q }), { status: 200 });
};
