export function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function jsonError(message: string, status = 400): Response {
  return json({ error: message }, status);
}

export function jsonErrors(errors: string[], status = 422): Response {
  return json({ errors }, status);
}
