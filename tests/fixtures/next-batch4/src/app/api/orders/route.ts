import { NextResponse } from 'next/server';
import { requireSession } from '../../../lib/auth.js';
import { errorResponse, okResponse } from '../../../lib/responses.js';

export async function GET(req: Request) {
  await requireSession(req.headers);
  const dynamicData = (globalThis as any).__data;
  if (req.headers.get('x-raw')) {
    return new NextResponse('ok', { status: 200 });
  }
  const out = NextResponse.json(dynamicData);
  return out;
}

export async function POST(req: Request) {
  const ok = req.headers.get('x-ok') === '1';
  if (!ok) {
    return errorResponse('Invalid input', 422);
  }
  if (req.headers.get('x-health')) {
    return NextResponse.json({ status: 'ok', at: new Date().toISOString() }, { status: ok ? 200 : 503 });
  }
  return okResponse({ created: true, tag: `order-${ok}` });
}
