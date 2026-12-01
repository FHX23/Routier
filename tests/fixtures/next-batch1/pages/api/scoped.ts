export default function handler(req: any, res: any) {
  const token = req.headers['authorization'];
  if (req.method === 'GET') {
    const filter = req.query.filter;
    return res.status(200).json({ filter, token });
  }
  if (req.method === 'POST') {
    return res.status(201).json({ created: true });
  }
  switch (req.method) {
    case 'DELETE': {
      const force = req.query.force;
      return res.status(200).json({ deleted: true, force });
    }
  }
}
