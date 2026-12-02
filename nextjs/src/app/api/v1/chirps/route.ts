import { type NextRequest, NextResponse } from "next/server";
import { MAX_PAGE, PAGE_SIZE, toChirpDto } from "@/lib/chirps";
import { getPrisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const pageParam = request.nextUrl.searchParams.get("page");
  let page = 1;
  if (pageParam !== null) {
    if (!/^\d+$/.test(pageParam)) {
      return NextResponse.json(
        { detail: "Page must be a positive integer." },
        { status: 400 },
      );
    }
    page = Number(pageParam);
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE) {
      return NextResponse.json(
        { detail: "Page must be a positive integer within range." },
        { status: 400 },
      );
    }
  }

  const prisma = getPrisma();
  const count = await prisma.chirp.count();
  const lastPage = count > 0 ? Math.ceil(count / PAGE_SIZE) : 1;

  if (page > lastPage) {
    return NextResponse.json({ detail: "Invalid page." }, { status: 404 });
  }

  const offset = (page - 1) * PAGE_SIZE;
  const rows = await prisma.chirp.findMany({
    include: { author: true },
    orderBy: { id: "desc" },
    take: PAGE_SIZE,
    skip: offset,
  });

  return NextResponse.json({
    count,
    next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
    previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
    results: rows.map(toChirpDto),
  });
}
