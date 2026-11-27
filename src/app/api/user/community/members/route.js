import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 48;
const NAME_MAX = 40;

function cleanName(raw) {
  const text = String(raw || "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "Member";
  return Array.from(text).slice(0, NAME_MAX).join("");
}

// Cursor format: "<joinedAt ms>_<id>"
function parseCursor(cursor) {
  if (!cursor || typeof cursor !== "string") return null;
  const index = cursor.indexOf("_");
  if (index < 1) return null;
  const ms = Number(cursor.slice(0, index));
  const id = cursor.slice(index + 1);
  if (!Number.isFinite(ms) || !id) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return { date, id };
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);

    const requested = parseInt(searchParams.get("limit") || "", 10);
    const limit = Number.isFinite(requested)
      ? Math.min(Math.max(requested, 1), MAX_LIMIT)
      : DEFAULT_LIMIT;

    const cursor = parseCursor(searchParams.get("cursor"));

    const where = {
      status: "ACTIVE",
      user: { isBlocked: false, deletedAt: null },
      ...(cursor
        ? {
            OR: [
              { joinedAt: { lt: cursor.date } },
              { joinedAt: cursor.date, id: { lt: cursor.id } },
            ],
          }
        : {}),
    };

    const rows = await prisma.communityJoin.findMany({
      where,
      orderBy: [{ joinedAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: {
        id: true,
        joinedAt: true,
        user: { select: { name: true } },
      },
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];

    return NextResponse.json(
      {
        members: page.map((row) => ({
          id: row.id,
          name: cleanName(row.user?.name),
        })),
        hasMore,
        nextCursor:
          hasMore && last ? `${last.joinedAt.getTime()}_${last.id}` : null,
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
        },
      }
    );
  } catch (error) {
    console.error("[community/members] failed:", error);
    return NextResponse.json(
      { error: "Failed to load members" },
      { status: 500 }
    );
  }
}