import { Router } from 'express';

export const itemsRouter = Router()
  .get('/', (_req, res) => res.json([]))
  .post('/', (_req, res) => res.status(201).json({ id: 1 }));
