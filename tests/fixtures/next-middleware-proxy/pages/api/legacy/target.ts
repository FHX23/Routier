export default async function handler(req: { method?: string; body?: { token?: string } }, res: { status: (code: number) => { json: (v: unknown) => void; end: () => void } }) {
  const { method } = req;
  switch (method) {
    case 'POST': {
      const { token } = req.body ?? {};
      return res.status(200).json({ ok: Boolean(token) });
    }
    default:
      return res.status(405).end();
  }
}
