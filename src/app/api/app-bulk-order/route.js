import { NextResponse, after } from "next/server";
import Razorpay from "razorpay";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { getActiveRedeemCode, computeDiscount, creditCommission } from "@/lib/redeem";
import { sendNotification } from "@/lib/notifications/send";

// Single place for the Shuddhikaran charge (paise), per product line
const SHUDDHIKARAN_PRICE_PAISE = 199 * 100;
const MAX_LINES = 50;
const MAX_QTY = 100;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let razorpayInstance = null;
function getRazorpay() {
  if (razorpayInstance) return razorpayInstance;
  const key_id = process.env.RAZORPAY_KEY_ID;
  const key_secret = process.env.RAZORPAY_KEY_SECRET;
  if (!key_id || !key_secret) throw new Error("Razorpay credentials not found");
  razorpayInstance = new Razorpay({ key_id, key_secret });
  return razorpayInstance;
}

function getUserId(request) {
  const userId = request.headers.get("x-user-id");
  if (!userId) throw new HttpError(401, "Unauthorized");
  return userId;
}

function errorResponse(error, fallback) {
  const status = error instanceof HttpError ? error.status : 500;
  const message = error?.message || fallback;
  console.error("[APP] bulk order error:", message);
  return NextResponse.json({ success: false, error: message, message }, { status });
}

// Keeps only productId, quantity and the Shuddhikaran flag from the client.
// Duplicate products are merged so one payment never creates two rows for the same product.
function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, "Your cart is empty");
  }
  if (items.length > MAX_LINES) throw new HttpError(400, "Too many items in one order");

  const map = new Map();
  for (const it of items) {
    const productId = it?.productId ? String(it.productId) : null;
    if (!productId) throw new HttpError(400, "Invalid cart item");
    const qty = Math.min(Math.max(parseInt(it.quantity) || 1, 1), MAX_QTY);
    const shud = it.shuddhikaranRequested === true || Number(it.shuddhikaranAmount) > 0;

    const prev = map.get(productId);
    if (prev) {
      prev.qty = Math.min(prev.qty + qty, MAX_QTY);
      prev.shud = prev.shud || shud;
    } else {
      map.set(productId, { productId, qty, shud });
    }
  }
  return [...map.values()];
}

// Prices come from the database, never from the client
async function priceCart({ items, redeemCode }) {
  const wanted = normalizeItems(items);

  const [products, redeem] = await Promise.all([
    prisma.product.findMany({
      where: { id: { in: wanted.map((w) => w.productId) } },
      select: { id: true, title: true, image: true, price: true, inStock: true, isActive: true },
    }),
    redeemCode ? getActiveRedeemCode(redeemCode) : Promise.resolve(null),
  ]);

  const byId = new Map(products.map((p) => [p.id, p]));

  const lines = wanted.map((w) => {
    const product = byId.get(w.productId);
    if (!product || product.isActive === false) {
      throw new HttpError(404, "An item in your cart is no longer available");
    }
    if (product.inStock === false) {
      throw new HttpError(400, `${product.title} is out of stock`);
    }
    const unitPaise = Math.round(Number(product.price) * 100);
    if (!(unitPaise > 0)) throw new HttpError(400, `Price is not set for ${product.title}`);

    const shuddhikaranPaise = w.shud ? SHUDDHIKARAN_PRICE_PAISE : 0;
    return {
      product,
      qty: w.qty,
      unitPaise,
      shuddhikaranPaise,
      linePaise: unitPaise * w.qty + shuddhikaranPaise,
    };
  });

  const subtotalPaise = lines.reduce((sum, l) => sum + l.linePaise, 0);
  const { payableAmount, discountAmount } = computeDiscount(
    subtotalPaise,
    redeem?.discountPercent ?? 0
  );
  const payablePaise = Math.round(payableAmount);
  const discountPaise = Math.round(discountAmount);

  // Split the discount across lines so the saved rows add up exactly to the amount charged
  let allocated = 0;
  lines.forEach((l, i) => {
    const share =
      i === lines.length - 1
        ? discountPaise - allocated
        : Math.round((l.linePaise * discountPaise) / subtotalPaise);
    l.discountPaise = Math.max(0, share);
    allocated += l.discountPaise;
    l.payablePaise = l.linePaise - l.discountPaise;
  });

  return { lines, redeem, subtotalPaise, payablePaise, discountPaise };
}

const mapOrder = (o) => ({
  orderId: o.orderId,
  productTitle: o.productTitle,
  productImage: o.productImage,
  quantity: o.quantity,
  unitPrice: o.unitPrice,
  totalPrice: o.totalAmount,
  shuddhikaranRequested: o.shuddhikaranRequested,
  shuddhikaranAmount: o.shuddhikaranAmount,
  deliveryStatus: o.deliveryStatus,
  estimatedDelivery: o.estimatedDelivery,
});

const alreadyDone = (orders) =>
  NextResponse.json({
    success: true,
    alreadyProcessed: true,
    orders: orders.map(mapOrder),
    orderIds: orders.map((o) => o.orderId),
  });

export async function POST(request) {
  const { searchParams } = new URL(request.url);
  if (searchParams.get("action") === "verify") return handleVerify(request);
  return handleCreate(request);
}

// CREATE
async function handleCreate(request) {
  try {
    const userId = getUserId(request);
    const body = await request.json();
    const { currency, items, redeemCode } = body;

    const priced = await priceCart({ items, redeemCode });

    const order = await getRazorpay().orders.create({
      amount: priced.payablePaise,
      currency: currency || "INR",
      receipt: `BULK_${Date.now()}_${userId.substring(0, 8)}`,
      notes: {
        userId,
        itemCount: String(priced.lines.length),
        type: "BULK_ORDER",
        source: "APP",
        redeemCode: priced.redeem?.code || "NONE",
      },
    });

    return NextResponse.json({
      success: true,
      order: { id: order.id, amount: order.amount, currency: order.currency },
      itemCount: priced.lines.length,
      discountApplied: priced.discountPaise > 0,
      discountAmount: priced.discountPaise,
    });
  } catch (error) {
    return errorResponse(error, "Failed to create order");
  }
}

// VERIFY
async function handleVerify(request) {
  try {
    const userId = getUserId(request);
    const body = await request.json();
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      userDetails = {},
      deliveryLocation = {},
      items,
      redeemCode,
    } = body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new HttpError(400, "Missing payment details");
    }

    const expected = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");
    const a = Buffer.from(expected);
    const b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HttpError(400, "Invalid payment signature");
    }

    // Idempotency: the whole batch is saved in one transaction, so any row means it is complete
    const existing = await prisma.order.findMany({
      where: { razorpayPaymentId: razorpay_payment_id, userId },
    });
    if (existing.length > 0) return alreadyDone(existing);

    const priced = await priceCart({ items, redeemCode });

    const estimatedDelivery = new Date();
    estimatedDelivery.setDate(estimatedDelivery.getDate() + 7);

    const stamp = Date.now().toString().slice(-10);
    const rows = priced.lines.map((l, i) => ({
      orderId: `ORD${stamp}${String(i).padStart(2, "0")}${Math.floor(Math.random() * 1000)
        .toString()
        .padStart(3, "0")}`,
      userId,
      productId: l.product.id,
      productTitle: l.product.title,
      productImage: l.product.image || null,
      quantity: l.qty,
      unitPrice: l.unitPaise / 100,
      totalAmount: l.payablePaise / 100,
      redeemCode: priced.redeem?.code || null,
      shuddhikaranRequested: l.shuddhikaranPaise > 0,
      shuddhikaranAmount: l.shuddhikaranPaise / 100,
      customerName: userDetails.name || "",
      customerPhone: userDetails.phone || "",
      customerEmail: userDetails.email || "",
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      paymentStatus: "SUCCESS",
      status: "CONFIRMED",
      deliveryStatus: "PENDING",
      estimatedDelivery,
      specialRequests: userDetails.specialRequests || null,
      addressType: deliveryLocation?.type === "coordinates" ? "GPS" : "MANUAL",
      latitude: deliveryLocation?.latitude || null,
      longitude: deliveryLocation?.longitude || null,
      fullAddress: deliveryLocation?.fullAddress || "",
      houseNo: deliveryLocation?.houseNo || userDetails.houseNo || null,
      address: deliveryLocation?.fullAddress || userDetails.address || null,
      landmark: deliveryLocation?.landmark || userDetails.landmark || null,
      pinCode: deliveryLocation?.pinCode || userDetails.pinCode || null,
    }));

    let createdOrders;
    try {
      // Three queries in total, whatever the number of products
      createdOrders = await prisma.$transaction(
        async (tx) => {
          await tx.order.createMany({ data: rows });
          const saved = await tx.order.findMany({
            where: { orderId: { in: rows.map((r) => r.orderId) } },
          });
          const byOrderId = new Map(saved.map((o) => [o.orderId, o]));
          const ordered = rows.map((r) => byOrderId.get(r.orderId));

          await tx.orderItem.createMany({
            data: ordered.map((o, i) => ({
              orderId: o.id,
              productId: rows[i].productId,
              quantity: rows[i].quantity,
              price: rows[i].unitPrice,
            })),
          });
          return ordered;
        },
        { maxWait: 5000, timeout: 15000 }
      );
    } catch (e) {
      // Double tap / retry race: return what was already saved
      if (e?.code === "P2002") {
        const again = await prisma.order.findMany({
          where: { razorpayPaymentId: razorpay_payment_id, userId },
        });
        if (again.length > 0) return alreadyDone(again);
      }
      throw e;
    }

    // Everything below runs after the response is sent
    after(async () => {
      const tasks = [];

      tasks.push(
        (async () => {
          const u = await prisma.user.findUnique({
            where: { id: userId },
            select: { phone: true, provider: true },
          });
          if (u && (!u.phone || u.provider === "GOOGLE")) {
            const data = {};
            if (userDetails.name) data.name = userDetails.name;
            if (userDetails.email) data.email = userDetails.email;
            if (userDetails.phone) data.phone = userDetails.phone;
            if (Object.keys(data).length > 0) {
              await prisma.user.update({ where: { id: userId }, data });
            }
          }
        })()
      );

      // Commission is credited once for the whole cart
      if (priced.redeem) {
        tasks.push(
          creditCommission({
            redeemCode: priced.redeem,
            userId,
            orderType: "PRODUCT",
            orderRefId: createdOrders[0].id,
            originalAmount: priced.subtotalPaise / 100,
            discountAmount: priced.discountPaise / 100,
          })
        );
      }

      tasks.push(
        sendNotification({
          userId,
          type: "ORDER",
          title: "Order Placed",
          body: `Your order for ${createdOrders.length} item${createdOrders.length > 1 ? "s" : ""} has been confirmed.`,
          data: { orderIds: createdOrders.map((o) => o.orderId).join(",") },
        })
      );

      const results = await Promise.allSettled(tasks);
      results.forEach((r) => {
        if (r.status === "rejected") console.error("[APP] post-order task failed:", r.reason);
      });
    });

    return NextResponse.json({
      success: true,
      message: `${createdOrders.length} orders created successfully`,
      orders: createdOrders.map(mapOrder),
      orderIds: createdOrders.map((o) => o.orderId),
    });
  } catch (error) {
    return errorResponse(error, "Payment verification failed");
  }
}