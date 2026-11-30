import { type NextRequest, NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';

const publicRoutes = ['/api/auth/**', '/.well-known/*'];

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith('/ping')) {
    return new Response('pong', { status: 200 });
  }

  if (pathname === '/api/health') {
    return NextResponse.json({ ok: true }, { status: 200 });
  }

  if (pathname.startsWith('/api/blocked')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  if (pathname.startsWith('/api/auth') || publicRoutes.some((p) => pathname.startsWith(p.replace(/\*/g, '')))) {
    return NextResponse.next();
  }

  const token = await getToken({ req: request });
  if (!token) {
    return NextResponse.redirect(new URL('/api/auth/guest', request.url));
  }

  if (pathname === '/api/internal-status') {
    return NextResponse.json({ status: 'ok' }, { status: 200 });
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/', '/api/:path*', '/((?!_next/static|_next/image|favicon.ico).*)'],
};
