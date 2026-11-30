export default function handler(req: { method?: string }, res: { status: (code: number) => { end: () => void; send: (body: string) => void } }) {
  if (req.method !== 'GET') return res.status(405).end();
  return res.status(200).send('CERT');
}
