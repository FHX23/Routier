import type { APIRoute } from 'astro';
import { json } from '../../../lib/responses';

export const ALL: APIRoute = async ({ request, params }) => {
  if (request.method === 'GET') {
    return json({ slug: params.slug });
  }
  if (request.method === 'POST') {
    const payload = await request.json();
    return json({ slug: params.slug, title: String(payload.title ?? '') }, 201);
  }
  return new Response(null, { status: 405 });
};
