import express, { Router } from 'express';
import { sendJson } from './helpers.js';
import { authenticateWith } from './passport.js';
import { requireSession } from './session.js';

const app = express();

const sessionRouter = Router();
sessionRouter.use(requireSession);
sessionRouter.get('/profile', (req, res) => {
  const row = (req as any).data;
  res.status(200).json({ data: row });
});

const cookieRouter = Router();
cookieRouter.use(authenticateWith('jwt-cookie'));
cookieRouter.get('/me', (req, res) => {
  res.send(`user-${req.query.id}`);
});

app.use('/session', sessionRouter);
app.use('/cookie', cookieRouter);

app.get('/direct-session', requireSession, (_req, res) => {
  res.sendFile('/tmp/doc.pdf');
});

app.get('/stream', (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});

app.post('/helper', (_req, res) => {
  sendJson(res, 201, { created: true });
});

app.get('/ternary', (req, res) => {
  const ok = Boolean(req.query.ok);
  res.status(ok ? 200 : 503).json({ ok });
});
