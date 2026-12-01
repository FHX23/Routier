import express from 'express';
import Joi from 'joi';
import { Status } from './enums-a.js';

const app = express();

const statusSchema = Joi.object({
  status: Joi.string().valid(...Object.values(Status)).required(),
  kind: Joi.string().valid(Status.Active).required(),
});

app.post('/status', (req, res) => {
  const { error } = statusSchema.validate(req.body);
  if (error) return res.status(400).end();
  res.status(200).json({ ok: true });
});
