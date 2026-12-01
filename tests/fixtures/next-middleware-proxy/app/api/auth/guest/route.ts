import { NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';

export async function GET(request: Request) {
  const token = await getToken({ req: request });
  if (token) {
    return NextResponse.redirect(new URL('/', request.url));
  }
  return NextResponse.json({ guest: true }, { status: 200 });
}
