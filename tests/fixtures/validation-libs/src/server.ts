import express from 'express';
import { createOrderSchema, listOrdersQuery } from '@schemas/yup-schemas';
import { searchWebhooksQuery } from '@schemas/valibot-schemas';

declare function validate(schema: unknown): express.RequestHandler;

const app = express();

app.get('/orders', validate({ query: listOrdersQuery }), (_req, res) => {
  res.json([]);
});

app.post('/orders', validate({ body: createOrderSchema }), (_req, res) => {
  res.status(201).json({ ok: true });
});

app.get('/webhooks', validate({ query: searchWebhooksQuery }), (_req, res) => {
  res.json([]);
});

export default app;
