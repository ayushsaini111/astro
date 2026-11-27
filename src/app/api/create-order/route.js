import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import { getActiveRedeemCode, computeDiscount } from "@/lib/redeem";
import { quotePooja } from "@/lib/poojaPricing";

function getRazorpay() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error("Razorpay credentials not found");
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

export async function POST(request) {
  try {
    const { currency, poojaId, mode, pandits, redeemCode } = await request.json();

    if (!poojaId) {
      return NextResponse.json({ success: false, error: "Missing required fields" }, { status: 400 });
    }

    // Server decides the price. Quote and redeem lookup run at the same time.
    const [q, redeem] = await Promise.all([
      quotePooja({ poojaId, mode, pandits }),
      redeemCode ? getActiveRedeemCode(redeemCode) : Promise.resolve(null),
    ]);

    const { payableAmount, discountAmount } = computeDiscount(q.totalPaise, redeem?.discountPercent ?? 0);

    // Razorpay accepts integer paise only
    const amountPaise = Math.round(payableAmount);

    const razorpay = getRazorpay();
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: currency || "INR",
      receipt: `rcpt_${Date.now()}_${poojaId}`,
      notes: {
        poojaId: String(poojaId),
        poojaTitle: q.pooja.title,
        mode: q.mode,
        pandits: String(q.pandits),
        redeemCode: redeem?.code || "",
      },
    });

    return NextResponse.json({
      success: true,
      order,
      quote: { mode: q.mode, pandits: q.pandits, total: q.total },
      discountApplied: discountAmount > 0,
      discountAmount,
    });
  } catch (error) {
    console.error("Error creating Razorpay order:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}