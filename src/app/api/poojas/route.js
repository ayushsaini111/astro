import { NextResponse } from "next/server";
import { Pool } from "pg";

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

function format(p, languages) {
  return {
    ...p,
    language: languages ?? (p.languages ? p.languages.split(",").filter(Boolean) : []),
    price: parseFloat(p.price),
    offer_price: parseFloat(p.offer_price),
    online_price: num(p.online_price),
    offline_price: num(p.offline_price),
    online_mrp: num(p.online_mrp),
    offline_mrp: num(p.offline_mrp),
    max_pandits: p.max_pandits ?? null,
    rating: parseFloat(p.rating),
  };
}

// Turns the CMS form into DB values. price/offer_price/mode/category are kept
// (derived from the default mode) so search, cards and old code keep working.
function derive(body) {
  const toNum = (v) => (v === "" || v === null || v === undefined ? null : Number(v));
  const online = toNum(body.online_price);
  const offline = toNum(body.offline_price);
  const defaultMode = body.default_mode === "offline" ? "offline" : "online";
  const defaultPrice = defaultMode === "offline" ? offline : online;

  if (!body.title || !(defaultPrice > 0)) {
    return { error: "Title and a price for the default mode are required" };
  }
  if ((online !== null && !(online > 0)) || (offline !== null && !(offline > 0))) {
    return { error: "Prices must be greater than 0" };
  }

  // M.R.P. is display-only and only kept when it is higher than the price
  const cleanMrp = (mrp, price) => (mrp !== null && price !== null && mrp > price ? mrp : null);
  const onlineMrp = cleanMrp(toNum(body.online_mrp), online);
  const offlineMrp = cleanMrp(toNum(body.offline_mrp), offline);
  const defaultMrp = defaultMode === "offline" ? offlineMrp : onlineMrp;

  const maxRaw = toNum(body.max_pandits);
  const maxPandits = maxRaw && maxRaw >= 1 ? Math.floor(maxRaw) : null;

  return {
    online,
    offline,
    onlineMrp,
    offlineMrp,
    defaultMode,
    maxPandits,
    price: defaultMrp ?? defaultPrice,
    offer_price: defaultPrice,
    mode: defaultMode === "offline" ? "At Home" : "Video Call",
    category: defaultMode === "offline" ? "onsite" : "online",
  };
}

// ---------------------------------------------------------------- GET
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const category = searchParams.get("category"); // optional, legacy

    let sql = `
      SELECT p.*,
             COALESCE(STRING_AGG(pl.language, ',' ORDER BY pl.language), '') AS languages
      FROM poojas p
      LEFT JOIN pooja_languages pl ON p.id = pl.pooja_id
    `;
    const params = [];
    if (category) {
      sql += " WHERE p.category = $1";
      params.push(category);
    }
    sql += " GROUP BY p.id ORDER BY p.popular DESC, p.created_at DESC";

    const rows = await query(sql, params);
    return NextResponse.json(rows.map((p) => format(p)));
  } catch (error) {
    console.error("Error fetching poojas:", error);
    return NextResponse.json({ error: "Failed to fetch poojas", details: error.message }, { status: 500 });
  }
}

// ---------------------------------------------------------------- POST
export async function POST(request) {
  const client = await pool.connect();
  try {
    const body = await request.json();
    const d = derive(body);
    if (d.error) return NextResponse.json({ error: d.error }, { status: 400 });

    await client.query("BEGIN");

    const result = await client.query(
      `INSERT INTO poojas
        (title, short_description, description, price, offer_price, duration, mode, image,
         rating, bookings, popular, category, filter,
         online_price, offline_price, default_mode, max_pandits,
         online_mrp, offline_mrp, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NOW(),NOW())
       RETURNING *`,
      [
        body.title,
        body.short_description || null,
        body.description || null,
        d.price,
        d.offer_price,
        body.duration || null,
        d.mode,
        body.image || null,
        body.rating || 0,
        body.bookings || "0",
        body.popular ?? false,
        d.category,
        body.filter || null,
        d.online,
        d.offline,
        d.defaultMode,
        d.maxPandits,
        d.onlineMrp,
        d.offlineMrp,
      ]
    );
    const created = result.rows[0];

    const languages = Array.isArray(body.languages) ? body.languages : [];
    if (languages.length > 0) {
      const ph = languages.map((_, i) => `($1, $${i + 2})`).join(",");
      await client.query(`INSERT INTO pooja_languages (pooja_id, language) VALUES ${ph}`, [created.id, ...languages]);
    }

    await client.query("COMMIT");
    return NextResponse.json(format(created, languages), { status: 201 });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error creating pooja:", error);
    return NextResponse.json({ error: "Failed to create pooja", details: error.message }, { status: 500 });
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------- PUT
export async function PUT(request) {
  const client = await pool.connect();
  try {
    const body = await request.json();
    if (!body.id) return NextResponse.json({ error: "Pooja ID is required" }, { status: 400 });

    const d = derive(body);
    if (d.error) return NextResponse.json({ error: d.error }, { status: 400 });

    await client.query("BEGIN");

    const result = await client.query(
      `UPDATE poojas SET
        title=$1, short_description=$2, description=$3, price=$4, offer_price=$5,
        duration=$6, mode=$7, image=$8, rating=$9, bookings=$10, popular=$11,
        category=$12, filter=$13, online_price=$14, offline_price=$15,
        default_mode=$16, max_pandits=$17, online_mrp=$18, offline_mrp=$19, updated_at=NOW()
       WHERE id=$20
       RETURNING *`,
      [
        body.title,
        body.short_description || null,
        body.description || null,
        d.price,
        d.offer_price,
        body.duration || null,
        d.mode,
        body.image || null,
        body.rating || 0,
        body.bookings || "0",
        body.popular ?? false,
        d.category,
        body.filter || null,
        d.online,
        d.offline,
        d.defaultMode,
        d.maxPandits,
        d.onlineMrp,
        d.offlineMrp,
        body.id,
      ]
    );

    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Pooja not found" }, { status: 404 });
    }

    await client.query("DELETE FROM pooja_languages WHERE pooja_id = $1", [body.id]);
    const languages = Array.isArray(body.languages) ? body.languages : [];
    if (languages.length > 0) {
      const ph = languages.map((_, i) => `($1, $${i + 2})`).join(",");
      await client.query(`INSERT INTO pooja_languages (pooja_id, language) VALUES ${ph}`, [body.id, ...languages]);
    }

    await client.query("COMMIT");
    return NextResponse.json(format(result.rows[0], languages));
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error updating pooja:", error);
    return NextResponse.json({ error: "Failed to update pooja", details: error.message }, { status: 500 });
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------- DELETE
export async function DELETE(request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (!id) return NextResponse.json({ error: "Pooja ID is required" }, { status: 400 });

    const result = await query("DELETE FROM poojas WHERE id = $1 RETURNING id", [id]);
    if (result.length === 0) return NextResponse.json({ error: "Pooja not found" }, { status: 404 });

    return NextResponse.json({ success: true, message: "Pooja deleted successfully", id: result[0].id });
  } catch (error) {
    console.error("Error deleting pooja:", error);
    return NextResponse.json({ error: "Failed to delete pooja", details: error.message }, { status: 500 });
  }
}