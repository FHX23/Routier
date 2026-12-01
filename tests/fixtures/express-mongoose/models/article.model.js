import mongoose from 'mongoose';

const articleSchema = new mongoose.Schema({
  title: { type: String, required: true },
  views: { type: Number, default: 0 },
  status: { type: String, enum: ['draft', 'published'] },
  tags: [String],
  published: Boolean,
});

export default mongoose.model('Article', articleSchema);
