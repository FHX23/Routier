import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';

const unAuthenticatedRoutes = ['/api/auth/**', '/api/invitations/*'];

export async function middleware(req: NextRequest) {
  const path = req.nextUrl.pathname;
  if (unAuthenticatedRoutes.some((pattern) => path.startsWith(pattern.replace(/\*/g, '')))) {
    return NextResponse.next();
  }
  const token = await getToken({ req });
  if (!token) {
    return NextResponse.redirect(new URL('/login', req.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/api/:path*'],
};
