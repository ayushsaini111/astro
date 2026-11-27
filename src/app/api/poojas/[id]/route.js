import { NextResponse } from "next/server";
import { Pool } from "pg";
import { prisma } from "@/lib/prisma";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false,
});

async function query(text, params) {
  const client = await pool.connect();
  try {
    const result = await client.query(text, params);
    return result.rows;
  } finally {
    client.release();
  }
}

const num = (v) => (v === null || v === undefined ? null : parseFloat(v));

// Gallery images are optional extras. If this query fails the page must still load.
async function loadImages(poojaId) {
  try {
    const rows = await prisma.pooja_images.findMany({
      where: { pooja_id: poojaId, section: "gallery" },
      orderBy: [{ sort_order: "asc" }, { id: "asc" }],
      select: { url: true },
    });
    return { gallery: rows.map((r) => r.url) };
  } catch (error) {
    console.error("Pooja images error:", error.message);
    return { gallery: [] };
  }
}

export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const poojaId = parseInt(id);
    if (!id || isNaN(poojaId)) {
      return NextResponse.json({ error: "Invalid pooja ID" }, { status: 400 });
    }

    const sql = `
      SELECT p.*,
             COALESCE(STRING_AGG(pl.language, ',' ORDER BY pl.language), '') AS languages
      FROM poojas p
      LEFT JOIN pooja_languages pl ON p.id = pl.pooja_id
      WHERE p.id = $1
      GROUP BY p.id
    `;

    const [rows, content, testimonials, images] = await Promise.all([
      query(sql, [poojaId]),
      prisma.pooja_content.findUnique({ where: { pooja_id: poojaId } }),
      prisma.pooja_testimonials.findMany({
        where: { pooja_id: poojaId },
        orderBy: { created_at: "desc" },
      }),
      loadImages(poojaId),
    ]);

    if (rows.length === 0) {
      return NextResponse.json({ error: "Pooja not found" }, { status: 404 });
    }

    const p = rows[0];
    return NextResponse.json({
      ...p,
      language: p.languages ? p.languages.split(",").filter(Boolean) : [],
      price: parseFloat(p.price),
      offer_price: parseFloat(p.offer_price),
      online_price: num(p.online_price),
      offline_price: num(p.offline_price),
      max_pandits: p.max_pandits ?? null,
      rating: parseFloat(p.rating),
      content: content || null,
      testimonials,
      images,
    });
  } catch (error) {
    console.error("Error fetching pooja:", error);
    return NextResponse.json({ error: "Failed to fetch pooja", details: error.message }, { status: 500 });
  }
}