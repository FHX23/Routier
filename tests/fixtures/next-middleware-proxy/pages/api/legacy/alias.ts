import targetHandler from './target';

export default async function handler(req: unknown, res: unknown) {
  return targetHandler(req as never, res as never);
}
