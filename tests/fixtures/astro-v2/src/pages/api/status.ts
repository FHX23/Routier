import type { APIRoute } from 'astro';

export const get: APIRoute = async ({ url }) => {
  const verbose = url.searchParams.get('verbose');
  return new Response(JSON.stringify({ ok: Boolean(verbose) }), { status: 200 });
};

export const del: APIRoute = async () => {
  return new Response(null, { status: 204 });
};
