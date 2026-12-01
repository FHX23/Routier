import { Router } from 'express';
import Article from '../models/article.model.js';

const router = Router();

router.post('/articles', async (req, res) => {
  const created = await Article.create(req.body);
  res.status(201).json(created);
});

router.put('/articles/:id', async (req, res) => {
  const updated = await Article.findByIdAndUpdate(req.params.id, req.body, { new: true });
  res.status(200).json(updated);
});

export default router;
