import { NextResponse, after } from "next/server";
import { prisma } from "@/lib/prisma";
import { createReminders } from "@/services/reminders";
import { sendBookingConfirmation } from "@/services/whatsapp";
import { sendNotification } from "@/lib/notifications/send";
import { quotePooja } from "@/lib/poojaPricing";

// Single place for the Shuddhikaran charge (paise), per product line.
// Keep the same value as app-product-order and app-bulk-order.
const SHUDDHIKARAN_PRICE_PAISE = 199 * 100;
const MAX_LINES = 50;
const MAX_QTY = 100;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function mapSlotToTime(slot) {
  const map = {
    "8-12": "08:00", "12-15": "12:00", "15-19": "15:00", "19-22": "19:00",
    SLOT_8_12: "08:00", SLOT_12_15: "12:00", SLOT_15_19: "15:00", SLOT_19_22: "19:00",
  };
  return map[slot] || "10:00";
}

// Keeps only productId, quantity and the Shuddhikaran flag from the client.
// Duplicate products are merged.
function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, "Cart is empty");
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

// Prices come from the database, never from the client.
async function priceLines(items) {
  const wanted = normalizeItems(items);

  const products = await prisma.product.findMany({
    where: { id: { in: wanted.map((w) => w.productId) } },
    select: { id: true, title: true, image: true, price: true, inStock: true, isActive: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  const lines = wanted.map((w) => {
    const product = byId.get(w.productId);
    if (!product || product.isActive === false) {
      throw new HttpError(404, "A product in your order is no longer available");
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

  const totalPaise = lines.reduce((sum, l) => sum + l.linePaise, 0);
  return { lines, totalPaise };
}

// Builds Order rows from priced lines.
function buildOrderRows({ lines, userId, userDetails, deliveryLocation }) {
  const estimatedDelivery = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const stamp = Date.now().toString().slice(-10);

  return lines.map((l, i) => ({
    orderId: `ORD${stamp}${String(i).padStart(2, "0")}${Math.floor(Math.random() * 1000)
      .toString()
      .padStart(3, "0")}`,
    userId,
    productId: l.product.id,
    productTitle: l.product.title,
    productImage: l.product.image || null,
    quantity: l.qty,
    unitPrice: l.unitPaise / 100,
    totalAmount: l.linePaise / 100,
    shuddhikaranRequested: l.shuddhikaranPaise > 0,
    shuddhikaranAmount: l.shuddhikaranPaise / 100,
    redeemCode: null,
    customerName: userDetails.name || "",
    customerPhone: userDetails.phone || "",
    customerEmail: userDetails.email || "",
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
}

// Saves all rows in 3 queries and returns the saved orders in the same order.
async function saveOrders(tx, rows) {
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
}

export async function POST(request) {
  try {
    const userId = request.headers.get("x-user-id");
    if (!userId) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { orderType, redeemCode } = body;

    // Hard rule, enforced server-side: wallet payment + redeem code can never combine
    if (redeemCode) {
      return NextResponse.json(
        { success: false, error: "Redeem codes cannot be used with wallet payment" },
        { status: 400 }
      );
    }

    if (!["POOJA", "PRODUCT", "PLAN", "CART"].includes(orderType)) {
      return NextResponse.json({ success: false, error: "Invalid orderType" }, { status: 400 });
    }

    let amount, purpose, buildRecord;
    let planInfo = null;

    if (orderType === "POOJA") {
      const { userDetails, pooja, mode, pandits, selectedDate, selectedTimeSlot } = body;
      if (!pooja?.id) {
        return NextResponse.json({ success: false, error: "Missing pooja" }, { status: 400 });
      }
      const q = await quotePooja({ poojaId: pooja.id, mode, pandits });
      amount = q.total; // exact wallet debit, can include paise (e.g. 3.40)
      purpose = "POOJA_PAYMENT";
      buildRecord = (tx) =>
        tx.booking.create({
          data: {
            bookingId: `RNT${Date.now()}${Math.floor(Math.random() * 1000)}`,
            userId,
            poojaId: Number(q.pooja.id),
            poojaTitle: q.pooja.title,
            poojaType: q.mode === "offline" ? "OFFLINE" : "ONLINE",
            poojaImage: q.pooja.image || null,
            duration: q.pooja.duration || null,
            panditCount: q.pandits,
            // Booking.amount is an Int (rupees). The wallet is debited the exact amount.
            amount: Math.round(q.total),
            originalPrice: Math.round(q.total),
            discount: 0,
            redeemCode: null,
            customerName: userDetails.name,
            customerPhone: userDetails.phone,
            customerEmail: userDetails.email,
            houseNo: userDetails.houseNo || null,
            address: userDetails.address || null,
            landmark: userDetails.landmark || null,
            pinCode: userDetails.pinCode || null,
            scheduledDate: selectedDate,
            scheduledTime: mapSlotToTime(selectedTimeSlot),
            status: "CONFIRMED",
            paymentStatus: "PAID",
          },
        });
    } else if (orderType === "PRODUCT") {
      const { userDetails = {}, deliveryLocation = {}, productDetails = {} } = body;

      // Shuddhikaran can arrive at the top level or inside productDetails
      const shuddhikaranRequested =
        body.shuddhikaranRequested === true || productDetails.shuddhikaranRequested === true;

      const priced = await priceLines([
        {
          productId: productDetails.productId,
          quantity: productDetails.quantity,
          shuddhikaranRequested,
        },
      ]);
      amount = priced.totalPaise / 100; // Order.totalAmount is Float
      purpose = "PRODUCT_PAYMENT";

      buildRecord = async (tx) => {
        const rows = buildOrderRows({
          lines: priced.lines,
          userId,
          userDetails,
          deliveryLocation,
        });
        const saved = await saveOrders(tx, rows);
        return saved[0]; // single object, as before
      };
    } else if (orderType === "CART") {
      // Multi-item single-payment wallet debit for Cart checkout
      const { userDetails = {}, deliveryLocation = {}, items } = body;

      const priced = await priceLines(items);
      amount = priced.totalPaise / 100;
      purpose = "PRODUCT_PAYMENT";

      buildRecord = async (tx) => {
        const rows = buildOrderRows({
          lines: priced.lines,
          userId,
          userDetails,
          deliveryLocation,
        });
        return saveOrders(tx, rows); // array, not a single record
      };
    } else {
      const { planId } = body;
      const plan = await prisma.plan.findUnique({ where: { id: planId } });
      if (!plan) {
        return NextResponse.json({ success: false, error: "Plan not found" }, { status: 404 });
      }
      planInfo = plan;
      amount = plan.price / 100; // plan.price stored in paise
      purpose = "PLAN_PAYMENT";
      buildRecord = async (tx) => {
        const now = new Date();
        const endDate = new Date(now);
        endDate.setDate(endDate.getDate() + plan.validDays);
        let actualEndDate = endDate;
        if (plan.planType === "TOPUP") {
          const activePlan = await tx.userPlan.findFirst({
            where: { userId, isActive: true, endDate: { gte: now }, plan: { planType: "MONTHLY" } },
          });
          if (activePlan) actualEndDate = activePlan.endDate;
        }
        return tx.userPlan.create({
          data: {
            userId,
            planId,
            remainingSeconds: plan.seconds,
            startDate: now,
            endDate: actualEndDate,
            isActive: true,
            redeemCode: null,
          },
        });
      };
    }

    const idempotencyKey = `wallet_${orderType}_${userId}_${Date.now()}`;

    const result = await prisma.$transaction(
      async (tx) => {
        // Atomic conditional debit: DB-level race protection, no separate read-then-write
        const debited = await tx.wallet.updateMany({
          where: { userId, balance: { gte: amount } },
          data: { balance: { decrement: amount } },
        });
        if (debited.count === 0) {
          throw new Error("INSUFFICIENT_BALANCE");
        }

        const wallet = await tx.wallet.findUnique({ where: { userId } });

        const transaction = await tx.transaction.create({
          data: {
            userId,
            walletId: wallet.id,
            amount,
            type: "DEBIT",
            purpose,
            status: "SUCCESS",
            idempotencyKey,
          },
        });

        const record = await buildRecord(tx);
        return { wallet, transaction, record };
      },
      { maxWait: 5000, timeout: 15000 }
    );

    // Runs after the response is sent, but Vercel keeps the function alive until it finishes.
    after(async () => {
      const run = async (label, fn) => {
        try {
          await fn();
        } catch (e) {
          console.error(`${label} failed (non-fatal):`, e?.message || e);
        }
      };

      if (orderType === "POOJA") {
        const b = result.record;

        await run("Push BOOKING", () =>
          sendNotification({
            userId,
            type: "BOOKING",
            title: "Booking Confirmed",
            body: `Your booking for "${b.poojaTitle}" on ${b.scheduledDate} has been confirmed.`,
            data: { bookingId: b.bookingId },
          })
        );

        await run("WhatsApp confirmation", async () => {
          const wa = await sendBookingConfirmation(b);
          if (!wa.success) throw new Error(wa.error);
        });

        await run("Reminders", () => createReminders(b.id, b.scheduledDate, b.scheduledTime));
      }

      if (orderType === "PRODUCT") {
        const o = result.record;
        await run("Push ORDER", () =>
          sendNotification({
            userId,
            type: "ORDER",
            title: "Order Confirmed",
            body: `Your order for "${o.productTitle}" has been placed. Estimated delivery in 7 days.`,
            data: { orderId: o.orderId },
          })
        );
      }

      if (orderType === "CART") {
        const orders = result.record;
        const first = orders[0];
        const more = orders.length > 1 ? ` and ${orders.length - 1} more` : "";
        await run("Push ORDER", () =>
          sendNotification({
            userId,
            type: "ORDER",
            title: "Order Confirmed",
            body: `Your order for "${first.productTitle}"${more} has been placed. Estimated delivery in 7 days.`,
            data: { orderId: first.orderId },
          })
        );
      }

      if (orderType === "PLAN" && planInfo) {
        const mins = Math.floor((planInfo.seconds || 0) / 60);
        const name = planInfo.name || planInfo.title || "Plan";
        await run("Push PLAN", () =>
          sendNotification({
            userId,
            type: "PLAN",
            title: "Plan Activated",
            body: `${name} is active. You have ${mins} minutes of call time, valid for ${planInfo.validDays} days.`,
            data: { planId: String(planInfo.id) },
          })
        );
      }
    });

    return NextResponse.json({
      success: true,
      message: "Paid with wallet successfully",
      newBalance: result.wallet.balance,
      record: result.record, // array for CART, single object otherwise
    });
  } catch (error) {
    if (error.message === "INSUFFICIENT_BALANCE") {
      return NextResponse.json({ success: false, error: "Insufficient wallet balance" }, { status: 400 });
    }
    if (error instanceof HttpError) {
      return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    }
    console.error("Wallet payment error:", error);
    return NextResponse.json({ success: false, error: error.message || "Wallet payment failed" }, { status: 500 });
  }
}