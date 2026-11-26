import { NextResponse } from 'next/server';
import type { ProjectSummary } from '../../../types.js';

export async function GET(): Promise<NextResponse<ProjectSummary[]>> {
  return NextResponse.json([]);
}

export async function POST(req: Request) {
  const body = await req.json();
  if (!body.name) {
    return NextResponse.json({ error: 'Name is required', code: 'MISSING_NAME' }, { status: 400 });
  }
  const project: ProjectSummary = { id: 'prj_1', name: body.name, archived: false };
  return NextResponse.json(project, { status: 201 });
}

export async function DELETE() {
  return new Response(null, { status: 204 });
}
