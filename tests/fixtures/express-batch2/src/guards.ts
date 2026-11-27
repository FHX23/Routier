import multer from 'multer';

const upload = multer();

export function ownershipGuard(req: any, res: any, next: any) {
  const { orgId } = req.body as { orgId: string };
  if (!orgId) return res.status(403).json({ error: 'Forbidden' });
  next();
}

export function uploadSingle(field: string) {
  return (req: any, res: any, next: any) => upload.single(field)(req, res, next);
}

export function uploadController(uploader: any) {
  return (req: any, res: any) => {
    uploader.any()(req, res, () => {
      res.status(200).json({ uploaded: true });
    });
  };
}
