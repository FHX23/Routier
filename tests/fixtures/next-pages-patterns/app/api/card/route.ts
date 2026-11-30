import { NextResponse } from 'next/server';
import { z } from 'zod';

const cardQuerySchema = z.object({
  title: z.string(),
  theme: z.string().optional(),
});

export async function GET(req: Request) {
  const url = new URL(req.url);
  const query = cardQuerySchema.parse(Object.fromEntries(url.searchParams));
  return NextResponse.json(query, { status: 200 });
}
