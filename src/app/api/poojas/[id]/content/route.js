import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

const SECTION = "gallery";
const MAX_IMAGES = 4;

async function loadImages(poojaId) {
  try {
    const rows = await prisma.pooja_images.findMany({
      where: { pooja_id: poojaId, section: SECTION },
      orderBy: [{ sort_order: "asc" }, { id: "asc" }],
      select: { url: true },
    });
    return rows.map((r) => r.url);
  } catch (error) {
    console.error("Pooja images error:", error.message);
    return [];
  }
}

// GET /api/poojas/:id/content
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const poojaId = parseInt(id);

    if (!poojaId) {
      return NextResponse.json({ success: false, error: "Invalid pooja id" }, { status: 400 });
    }

    const [content, images] = await Promise.all([
      prisma.pooja_content.findUnique({ where: { pooja_id: poojaId } }),
      loadImages(poojaId),
    ]);

    return NextResponse.json({ success: true, content: content || null, images });
  } catch (error) {
    console.error("Get pooja content error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

// PUT /api/poojas/:id/content  (upsert: create if missing, update if exists)
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const poojaId = parseInt(id);
    const body = await request.json();

    if (!poojaId) {
      return NextResponse.json({ success: false, error: "Invalid pooja id" }, { status: 400 });
    }

    const data = {
      hero_subtitle: body.hero_subtitle || null,
      hero_access: body.hero_access || null,
      hero_benefits: body.hero_benefits || [],
      about_title: body.about_title || null,
      about_content: body.about_content || null,
      live_title: body.live_title || null,
      live_content: body.live_content || null,
      process_intro: body.process_intro || null,
      process_steps: body.process_steps || [],
      cultural_title: body.cultural_title || null,
      cultural_story: body.cultural_story || null,
      cultural_chapters: body.cultural_chapters || [],
      cultural_closing: body.cultural_closing || null,
      faqs: body.faqs || [],
      closing_title: body.closing_title || null,
      closing_description: body.closing_description || null,
      closing_tags: body.closing_tags || [],
    };

    const content = await prisma.pooja_content.upsert({
      where: { pooja_id: poojaId },
      update: data,
      create: { pooja_id: poojaId, ...data },
    });

    // Extra images: only touched when the editor sent the list
    let images;
    if (Array.isArray(body.images)) {
      const urls = [...new Set(body.images.map((u) => String(u).trim()).filter(Boolean))].slice(0, MAX_IMAGES);
      await prisma.$transaction([
        prisma.pooja_images.deleteMany({ where: { pooja_id: poojaId, section: SECTION } }),
        prisma.pooja_images.createMany({
          data: urls.map((url, i) => ({ pooja_id: poojaId, section: SECTION, url, sort_order: i })),
        }),
      ]);
      images = urls;
    }

    return NextResponse.json({ success: true, content, ...(images ? { images } : {}) });
  } catch (error) {
    console.error("Save pooja content error:", error);
    if (error.code === "P2003") {
      return NextResponse.json({ success: false, error: "Pooja not found" }, { status: 404 });
    }
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}