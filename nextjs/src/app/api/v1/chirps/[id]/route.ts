import { type NextRequest, NextResponse } from "next/server";
import { toChirpDto } from "@/lib/chirps";
import { getPrisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id: rawId } = await context.params;
  if (!/^\d+$/.test(rawId)) {
    return NextResponse.json({ detail: "Not found." }, { status: 404 });
  }

  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id < 1) {
    return NextResponse.json({ detail: "Not found." }, { status: 404 });
  }

  const prisma = getPrisma();
  const chirp = await prisma.chirp.findUnique({
    where: { id },
    include: { author: true },
  });

  if (!chirp) {
    return NextResponse.json({ detail: "Not found." }, { status: 404 });
  }

  return NextResponse.json(toChirpDto(chirp));
}
