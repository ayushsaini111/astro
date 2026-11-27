import { NextResponse } from "next/server";
import {
  SLAB_KEY, OFFLINE_KEY, getSlabs, getOfflineContent,
  cleanSlabs, cleanOffline, writeState,
} from "@/lib/poojaPricing";

export async function GET() {
  try {
    const [slabs, offline] = await Promise.all([getSlabs(), getOfflineContent()]);
    return NextResponse.json({ success: true, slabs, offline });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function PUT(request) {
  try {
    const body = await request.json();

    if (body.slabs !== undefined) {
      const slabs = cleanSlabs(body.slabs);
      if (slabs.length === 0) {
        return NextResponse.json({ success: false, error: "Add at least one valid slab" }, { status: 400 });
      }
      await writeState(SLAB_KEY, slabs);
    }

    if (body.offline !== undefined) {
      await writeState(OFFLINE_KEY, cleanOffline(body.offline));
    }

    return GET();
  } catch (error) {
    console.error("Save pooja config error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}