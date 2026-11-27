export function requireSession(req: any, res: any, next: any) {
  if (!req.session?.accountId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

export function requireAuth(_req: any, _res: any, next: any) {
  next();
}
