import type { InferType } from 'yup';
import { createOrderSchema } from '@schemas/yup-schemas';

export async function POST(req: Request) {
  const body = await req.json();
  const parsed = await createOrderSchema.validate(body);
  return Response.json(parsed);
}

export async function PUT(req: Request) {
  const data: InferType<typeof createOrderSchema> = await req.json();
  return Response.json(data);
}
