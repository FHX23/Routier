import express from 'express';
import Joi from 'joi';
import { ALLOWED_KINDS } from './constants.js';
import { ownershipGuard, uploadController, uploadSingle } from './guards.js';

const app = express();
const fakeUpload = { any: () => (_req: any, _res: any, cb: any) => cb() };

const createOrderSchema = Joi.object<Record<string, unknown>>({
  kind: Joi.string().valid(...ALLOWED_KINDS).required(),
  count: Joi.number().integer().min(1).required(),
});

const listQuerySchema = Joi.object({
  status: Joi.string().valid(...ALLOWED_KINDS).required(),
  page: Joi.number().min(1),
});

app.post('/tasks', ownershipGuard, (req, res) => {
  const { title } = req.body;
  res.status(201).json({ title });
});

app.post('/avatars', uploadSingle('avatar'), (req, res) => {
  if (!req.file) return res.status(400).end();
  res.json({ ok: true });
});

app.post('/attachments', uploadController(fakeUpload));

app.post('/direct-file', (req, res) => {
  if (!req.files) return res.status(400).end();
  res.json({ ok: true });
});

app.post('/joi-destructured', (req, res) => {
  const { body } = req;
  const { error, value } = createOrderSchema.validate(body);
  if (error) return res.status(400).json({ error });
  res.json(value);
});

app.get('/joi-query', (req, res) => {
  const { status, page } = req.query;
  const { error } = listQuerySchema.validate({ status, page });
  if (error) return res.status(400).json({ error });
  res.json({ status, page });
});
