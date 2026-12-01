import { NextResponse } from 'next/server';

export async function POST(req: Request) {
  const formData = await req.formData();
  const avatar = formData.get('avatar') as File;
  const imageUrl = formData.get('imageUrl') as string;
  const uploadSize = Number(formData.get('uploadSize'));
  const photoTitle = formData.get('photoTitle') as string | null;
  return NextResponse.json({ avatar: Boolean(avatar), imageUrl, uploadSize, photoTitle });
}
