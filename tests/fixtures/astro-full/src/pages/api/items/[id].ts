import type { APIRoute } from 'astro';
import { json, jsonError } from '../../../lib/responses';

export const GET: APIRoute = async ({ params }) => {
  return json({ id: params.id });
};

export const DELETE: APIRoute = async ({ cookies }) => {
  const token = cookies.get('portal_session')?.value;
  if (!token) return jsonError('Unauthorized', 401);
  return new Response(null, { status: 204 });
};
