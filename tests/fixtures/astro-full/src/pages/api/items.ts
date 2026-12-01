import type { APIRoute } from 'astro';
import { getAdminSession } from '../../lib/auth';
import { json, jsonError, jsonErrors } from '../../lib/responses';
import { validateItem } from '../../lib/validators';

export const prerender = false;

export const GET: APIRoute = async ({ url }) => {
  const q = url.searchParams.get('search') ?? '';
  const limit = url.searchParams.get('limit') ?? '20';
  return json({ items: [], q, limit });
};

export const POST: APIRoute = async ({ request, cookies }) => {
  const session = await getAdminSession({ cookies, request });
  if (!session) return jsonError('Unauthorized', 401);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError('Invalid JSON');
  }

  const result = validateItem(body);
  if (!result.ok || !result.data) return jsonErrors(result.errors);

  return json({ ok: true, item: result.data }, 201);
};
