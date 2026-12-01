import { NextResponse } from 'next/server';

export function okResponse<T>(data: T) {
  return NextResponse.json(data);
}

export function errorResponse(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}
