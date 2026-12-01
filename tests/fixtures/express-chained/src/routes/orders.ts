import express from 'express';

const ordersRouter = express.Router();
ordersRouter
  .post('/bulk', (_req, res) => res.status(201).json({ ok: true }))
  .get('/:id', (_req, res) => res.json({ id: 1 }));

export default ordersRouter;
