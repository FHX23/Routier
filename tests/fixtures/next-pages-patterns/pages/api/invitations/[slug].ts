import type { NextApiRequest, NextApiResponse } from 'next';
import { acceptInviteSchema, createInviteSchema, validateWithSchema } from '../../../lib/validate';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req;

  switch (method) {
    case 'GET':
      await handleGET(req, res);
      break;
    case 'POST':
      await handlePOST(req, res);
      break;
    case 'PUT':
      await handlePUT(req, res);
      break;
    default:
      res.status(405).end();
  }
}

async function handleGET(req: NextApiRequest, res: NextApiResponse) {
  const { filter } = req.query;
  return res.status(200).json({ filter });
}

async function handlePOST(req: NextApiRequest, res: NextApiResponse) {
  const data = validateWithSchema(createInviteSchema, req.body);
  return res.status(201).json(data);
}

async function handlePUT(req: NextApiRequest, res: NextApiResponse) {
  const { inviteToken } = req.query;
  const data = validateWithSchema(acceptInviteSchema, req.body);
  return res.status(200).json({ inviteToken, data });
}
