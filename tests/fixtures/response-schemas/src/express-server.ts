import express, { type Request, type Response } from 'express';
import type { InvoiceDto } from './types.js';

const app = express();

app.get('/invoices', (_req: Request, res: Response<InvoiceDto[]>) => {
  res.json([]);
});

app.post('/invoices', (req: Request, res: Response) => {
  const created: InvoiceDto = { invoiceNumber: 'INV-001', total: Number(req.body.total), paid: false };
  res.status(201).json(created);
});

app.get('/invoices/health', (_req: Request, res: Response) => {
  res.json({ ok: true, service: 'billing', uptime: 120 });
});

app.delete('/invoices/:id', (_req: Request, res: Response) => {
  res.sendStatus(204);
});

export default app;
