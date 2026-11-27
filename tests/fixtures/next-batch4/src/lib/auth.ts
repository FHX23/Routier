export async function requireSession(headers: Headers) {
  const payload = { auth: async (_opts: { headers: Headers }) => ({ user: { id: '1' } }) };
  return payload.auth({ headers });
}
