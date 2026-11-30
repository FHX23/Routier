export default async function POST(req: { headers: Record<string, string | undefined> }, res: { status: (code: number) => { end: () => void } }) {
  const sig = req.headers['x-webhook-signature'];
  if (!sig) return res.status(400).end();
  return res.status(200).end();
}
