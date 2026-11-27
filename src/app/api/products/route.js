// src/app/api/products/route.js
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

const MAX_HIGHLIGHTS = 8;

function cleanHighlights(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((r) => ({
      label: String(r?.label ?? "").trim(),
      value: String(r?.value ?? "").trim(),
    }))
    .filter((r) => r.label && r.value)
    .slice(0, MAX_HIGHLIGHTS);
}

function cleanDays(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 && n <= 60 ? n : null;
}

function cleanText(value) {
  const s = typeof value === "string" ? value.trim() : "";
  return s || null;
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const category = searchParams.get("category") || "All";
    const search = searchParams.get("search") || "";
    const sort = searchParams.get("sort") || "popularity";
    const tags = searchParams.get("tags") || "";
    const page = parseInt(searchParams.get("page") || "1");
    const limit = parseInt(searchParams.get("limit") || "20");
    const skip = (page - 1) * limit;

    const where = { isActive: true };

    if (category && category !== "All") {
      where.category = category;
    }

    if (search) {
      where.OR = [
        { title: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
        { shortDescription: { contains: search, mode: "insensitive" } },
        { category: { contains: search, mode: "insensitive" } },
        { tags: { has: search.toLowerCase() } },
      ];
    }

    if (tags) {
      const tagList = tags.split(",").map((t) => t.trim()).filter(Boolean);
      if (tagList.length > 0) {
        where.tags = { hasSome: tagList };
      }
    }

    let orderBy = {};
    switch (sort) {
      case "price-low": orderBy = { price: "asc" }; break;
      case "price-high": orderBy = { price: "desc" }; break;
      case "rating": orderBy = { rating: "desc" }; break;
      case "newest": orderBy = { createdAt: "desc" }; break;
      default: orderBy = { reviews: "desc" };
    }

    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        include: {
          testimonials: { orderBy: { date: "desc" }, take: 5 },
        },
      }),
      prisma.product.count({ where }),
    ]);

    const allProducts = await prisma.product.findMany({
      where: { isActive: true },
      select: { tags: true },
    });

    const allTags = [...new Set(allProducts.flatMap((p) => p.tags))].sort();

    const categoryCounts = await prisma.product.groupBy({
      by: ["category"],
      where: { isActive: true },
      _count: { category: true },
    });

    return NextResponse.json({
      success: true,
      products,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      meta: { allTags, categoryCounts },
    });
  } catch (error) {
    console.error("Products API error:", error);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}

// POST /api/products
export async function POST(request) {
  try {
    const body = await request.json();
    const {
      title, shortDescription, description, longDescription,
      category, price, originalPrice,
      image, images, inStock,
      benefits, tags, specifications,
      highlights, deliveryDays, sellerName,
    } = body;

    if (!title || !category || !price) {
      return NextResponse.json(
        { success: false, error: "title, category, price are required" },
        { status: 400 }
      );
    }

    const product = await prisma.product.create({
      data: {
        title,
        shortDescription,
        description,
        longDescription,
        category,
        price: parseFloat(price),
        originalPrice: originalPrice ? parseFloat(originalPrice) : null,
        image,
        images: images || [],
        inStock: inStock ?? true,
        isActive: true,
        benefits: benefits || [],
        tags: tags || [],
        specifications: specifications || {},
        highlights: cleanHighlights(highlights),
        deliveryDays: cleanDays(deliveryDays),
        sellerName: cleanText(sellerName),
      },
    });

    return NextResponse.json({ success: true, product });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}

// PUT /api/products
export async function PUT(request) {
  try {
    const body = await request.json();
    const {
      id,
      title, shortDescription, description, longDescription,
      category, price, originalPrice,
      image, images, inStock, isActive,
      benefits, tags, specifications,
      rating, reviews,
      highlights, deliveryDays, sellerName,
    } = body;

    if (!id) {
      return NextResponse.json(
        { success: false, error: "Product ID is required" },
        { status: 400 }
      );
    }

    if (!title || !category || price === undefined) {
      return NextResponse.json(
        { success: false, error: "title, category, price are required" },
        { status: 400 }
      );
    }

    const product = await prisma.product.update({
      where: { id },
      data: {
        title,
        shortDescription,
        description,
        longDescription,
        category,
        price: parseFloat(price),
        originalPrice:
          originalPrice !== undefined && originalPrice !== null && originalPrice !== ""
            ? parseFloat(originalPrice)
            : null,
        image,
        images: images || [],
        inStock: inStock ?? true,
        isActive: isActive ?? true,
        benefits: benefits || [],
        tags: tags || [],
        specifications: specifications || {},
        ...(rating !== undefined && { rating: parseFloat(rating) }),
        ...(reviews !== undefined && { reviews: parseInt(reviews) }),
        ...(highlights !== undefined && { highlights: cleanHighlights(highlights) }),
        ...(deliveryDays !== undefined && { deliveryDays: cleanDays(deliveryDays) }),
        ...(sellerName !== undefined && { sellerName: cleanText(sellerName) }),
      },
      include: {
        testimonials: { orderBy: { date: "desc" }, take: 5 },
      },
    });

    return NextResponse.json({ success: true, product });
  } catch (error) {
    console.error("Update product error:", error);
    if (error.code === "P2025") {
      return NextResponse.json(
        { success: false, error: "Product not found" },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}

// DELETE /api/products?id=xxx
export async function DELETE(request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json(
        { success: false, error: "Product ID is required" },
        { status: 400 }
      );
    }

    await prisma.product.delete({ where: { id } });

    return NextResponse.json({
      success: true,
      message: "Product deleted successfully",
    });
  } catch (error) {
    console.error("Delete product error:", error);
    if (error.code === "P2025") {
      return NextResponse.json(
        { success: false, error: "Product not found" },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}