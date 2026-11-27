import { NextResponse, after } from "next/server";
import Razorpay from "razorpay";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { getActiveRedeemCode, computeDiscount, creditCommission } from "@/lib/redeem";
import { sendNotification } from "@/lib/notifications/send";

// Single place for the Shuddhikaran charge (paise)
const SHUDDHIKARAN_PRICE_PAISE = 199 * 100;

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
  console.error("[APP] product order error:", message);
  return NextResponse.json({ success: false, error: message, message }, { status });
}

// Price comes from the database, never from the client
async function priceOrder({ productId, quantity, shuddhikaranRequested, redeemCode }) {
  if (!productId) throw new HttpError(400, "Product is required");
  const qty = Math.min(Math.max(parseInt(quantity) || 1, 1), 100);

  const [product, redeem] = await Promise.all([
    prisma.product.findUnique({
      where: { id: String(productId) },
      select: { id: true, title: true, image: true, price: true, inStock: true, isActive: true },
    }),
    redeemCode ? getActiveRedeemCode(redeemCode) : Promise.resolve(null),
  ]);

  if (!product || product.isActive === false) throw new HttpError(404, "Product not found");
  if (product.inStock === false) throw new HttpError(400, "This product is out of stock");

  const unitPaise = Math.round(Number(product.price) * 100);
  if (!(unitPaise > 0)) throw new HttpError(400, "Price is not set for this product");

  const shuddhikaranPaise = shuddhikaranRequested ? SHUDDHIKARAN_PRICE_PAISE : 0;
  const subtotalPaise = unitPaise * qty + shuddhikaranPaise;
  const { payableAmount, discountAmount } = computeDiscount(
    subtotalPaise,
    redeem?.discountPercent ?? 0
  );

  return {
    product,
    qty,
    redeem,
    unitPaise,
    shuddhikaranPaise,
    subtotalPaise,
    payablePaise: Math.round(payableAmount),
    discountPaise: Math.round(discountAmount),
  };
}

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
    const { currency, productId, quantity, shuddhikaranRequested, redeemCode } = body;

    const priced = await priceOrder({ productId, quantity, shuddhikaranRequested, redeemCode });

    const order = await getRazorpay().orders.create({
      amount: priced.payablePaise,
      currency: currency || "INR",
      receipt: `APP_${Date.now()}_${String(productId).slice(0, 8)}`,
      notes: {
        productId: String(productId),
        productTitle: String(priced.product.title).slice(0, 200),
        quantity: String(priced.qty),
        shuddhikaranRequested: shuddhikaranRequested ? "true" : "false",
        userId,
        redeemCode: priced.redeem?.code || "",
        source: "APP",
      },
    });

    return NextResponse.json({
      success: true,
      order: { id: order.id, amount: order.amount, currency: order.currency },
      discountApplied: priced.discountPaise > 0,
      discountAmount: priced.discountPaise,
    });
  } catch (error) {
    return errorResponse(error, "Order creation failed");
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
      productDetails = {},
      shuddhikaranRequested = false,
      redeemCode,
    } = body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new HttpError(400, "Missing payment details");
    }
    if (!productDetails.productId) throw new HttpError(400, "Product is required");

    const expected = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");
    const a = Buffer.from(expected);
    const b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HttpError(400, "Invalid payment signature");
    }

    const productId = String(productDetails.productId);

    // Idempotency: same payment + same product is processed once
    const existing = await prisma.order.findFirst({
      where: { razorpayPaymentId: razorpay_payment_id, productId },
    });
    if (existing) {
      return NextResponse.json({ success: true, alreadyProcessed: true, order: existing });
    }

    const priced = await priceOrder({
      productId,
      quantity: productDetails.quantity,
      shuddhikaranRequested,
      redeemCode,
    });

    const orderId = `ORD${Date.now().toString().slice(-10)}${Math.floor(Math.random() * 1000)
      .toString()
      .padStart(3, "0")}`;
    const estimatedDelivery = new Date();
    estimatedDelivery.setDate(estimatedDelivery.getDate() + 7);

    let order;
    try {
      order = await prisma.$transaction(async (tx) => {
        const created = await tx.order.create({
          data: {
            orderId,
            userId,
            productId,
            productTitle: priced.product.title,
            productImage: priced.product.image || null,
            quantity: priced.qty,
            unitPrice: priced.unitPaise / 100,
            totalAmount: priced.payablePaise / 100,
            shuddhikaranRequested: !!shuddhikaranRequested,
            shuddhikaranAmount: priced.shuddhikaranPaise / 100,
            redeemCode: priced.redeem?.code || null,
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
            houseNo: userDetails.houseNo || null,
            address: userDetails.address || deliveryLocation?.fullAddress || null,
            landmark: userDetails.landmark || null,
            pinCode: userDetails.pinCode || null,
          },
        });
        await tx.orderItem.create({
          data: {
            orderId: created.id,
            productId,
            quantity: priced.qty,
            price: priced.unitPaise / 100,
          },
        });
        return created;
      });
    } catch (e) {
      // Double tap / retry race: return the order that already exists
      if (e?.code === "P2002") {
        const again = await prisma.order.findFirst({
          where: { razorpayPaymentId: razorpay_payment_id, productId },
        });
        if (again) {
          return NextResponse.json({ success: true, alreadyProcessed: true, order: again });
        }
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
            if (userDetails.houseNo) data.houseNo = userDetails.houseNo;
            if (userDetails.address) data.address = userDetails.address;
            if (userDetails.landmark) data.landmark = userDetails.landmark;
            if (userDetails.pinCode) data.pinCode = userDetails.pinCode;
            if (Object.keys(data).length > 0) {
              await prisma.user.update({ where: { id: userId }, data });
            }
          }
        })()
      );

      if (priced.redeem) {
        tasks.push(
          creditCommission({
            redeemCode: priced.redeem,
            userId,
            orderType: "PRODUCT",
            orderRefId: order.id,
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
          body: `Your order for "${order.productTitle}" has been confirmed.`,
          data: { orderId: order.orderId },
        })
      );

      const results = await Promise.allSettled(tasks);
      results.forEach((r) => {
        if (r.status === "rejected") console.error("[APP] post-order task failed:", r.reason);
      });
    });

    return NextResponse.json({
      success: true,
      message: "Order placed successfully",
      order: {
        orderId: order.orderId,
        id: order.id,
        status: order.status,
        deliveryStatus: order.deliveryStatus,
        estimatedDelivery: order.estimatedDelivery,
        totalAmount: order.totalAmount,
      },
    });
  } catch (error) {
    return errorResponse(error, "Payment verification failed");
  }
}