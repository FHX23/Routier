import { NextResponse } from 'next/server';
import { z } from 'zod';
import { MAX_TITLE_LEN, MIN_TITLE_LEN } from './limits.js';

const payloadSchema = z.object({
  title: z.string().min(MIN_TITLE_LEN).max(MAX_TITLE_LEN),
  nickname: z.string().nullish(),
  state: z.enum(['open', 'closed'], { error: 'Invalid state' }),
  code: z.union([z.string(), z.number()], { error: 'Invalid code' }),
  meta: z.custom<Record<string, Array<string>>>(),
});

export async function POST(req: Request) {
  const body = payloadSchema.parse(await req.json());
  return NextResponse.json(body);
}
