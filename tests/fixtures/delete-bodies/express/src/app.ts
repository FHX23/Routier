import express from 'express';

const app = express();
app.delete('/items', (req, res) => {
  const { reason } = req.body;
  res.json({ deleted: true, reason });
});
