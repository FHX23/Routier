import express, { Router } from 'express';
import { requireAuth, requireSession } from './middleware.js';
import { authenticateWith } from './passport.js';

const app = express();

const adminRouter = Router();
adminRouter.use(requireSession);
adminRouter.use(requireAuth);
adminRouter.get('/settings', (_req, res) => {
  res.status(200).json({ enabled: true });
});

const parentRouter = Router();
parentRouter.use(requireSession);
const childRouter = Router();
childRouter.use(requireAuth);
childRouter.get('/audit', (_req, res) => {
  res.status(200).json({ entries: [] });
});
parentRouter.use('/child', childRouter);

app.post('/logout', (req: any, res) => {
  if (!req.body?.confirm) return res.status(401).json({ error: 'Confirm required' });
  req.session.destroy(() => res.status(204).end());
});

app.post('/login-dollar', (req: any, res) => {
  if (!req.body?.token) return res.status(401).json({ error: 'Invalid token' });
  req.session.user$ = { id: 1 };
  res.status(200).json({ ok: true });
});

app.use('/admin', adminRouter);
app.use('/parent', parentRouter);

app.get('/cookie-dollar', authenticateWith('jwt$$'), (_req, res) => {
  res.status(200).json({ ok: true });
});
