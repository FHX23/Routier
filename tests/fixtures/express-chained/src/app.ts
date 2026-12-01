import express, { Router } from 'express';
import { itemsRouter } from './routes/items.js';
import ordersRouter from './routes/orders.js';

const app = express();
const api = Router();
api.use('/items', itemsRouter).use('/orders', ordersRouter);
app.use('/api', api).use('/inline', Router().get('/ping', (_req, res) => res.json({ ok: true })).post('/pong', (_req, res) => res.json({ ok: true })));
