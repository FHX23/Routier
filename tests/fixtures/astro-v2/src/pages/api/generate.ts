import type { APIRoute } from 'astro';

export const post: APIRoute = async (context) => {
  const { prompt, temperature } = await context.request.json();
  if (!prompt) {
    return new Response(JSON.stringify({ error: 'missing prompt' }), { status: 400 });
  }
  const token = context.request.headers.get('x-api-key');
  if (!token) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
  }
  return new Response(JSON.stringify({ ok: true, temperature: temperature ?? 0.7 }), { status: 200 });
};
