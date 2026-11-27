import { NextResponse } from 'next/server';

export async function DELETE(req: Request) {
  const { reason } = await req.json();
  return NextResponse.json({ deleted: true, reason });
}
