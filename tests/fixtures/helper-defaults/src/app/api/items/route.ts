import { NextResponse } from 'next/server';
import { errorResponse } from '../../../lib/responses.js';

export async function POST(req: Request) {
  if (!req.headers.get('x-ok')) {
    return errorResponse('Value $& is invalid');
  }
  return NextResponse.json({ created: true }, { status: 201 });
}
