import * as v from 'valibot';
import { createWebhookSchema } from '@schemas/valibot-schemas';

export async function POST(req: Request) {
  const body = await req.json();
  const payload = v.parse(createWebhookSchema, body);
  return Response.json(payload);
}

export async function PATCH(req: Request) {
  const payload: v.InferInput<typeof createWebhookSchema> = await req.json();
  return Response.json(payload);
}
