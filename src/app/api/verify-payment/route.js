import crypto from "crypto";
import { after } from "next/server";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { createReminders } from "@/services/reminders";
import { sendBookingConfirmation } from "@/services/whatsapp";
import { getActiveRedeemCode, computeDiscount, creditCommission } from "@/lib/redeem";
import { sendNotification } from "@/lib/notifications/send";
import { quotePooja } from "@/lib/poojaPricing";

function mapSlotToTime(slot) {
  const map = {
    "8-12": "08:00", "12-15": "12:00", "15-19": "15:00", "19-22": "19:00",
    SLOT_8_12: "08:00", SLOT_12_15: "12:00", SLOT_15_19: "15:00", SLOT_19_22: "19:00",
  };
  return map[slot] || "10:00";
}

export async function POST(request) {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      userDetails,
      pooja,
      mode,
      pandits,
      selectedDate,
      selectedTimeSlot,
      userId,
      redeemCode,
    } = await request.json();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return NextResponse.json({ success: false, message: "Missing payment details" }, { status: 400 });
    }
    if (!pooja?.id) {
      return NextResponse.json({ success: false, message: "Missing pooja" }, { status: 400 });
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      return NextResponse.json({ success: false, message: "Invalid payment signature" }, { status: 400 });
    }

    // Same server-side quote as create-order, with the redeem lookup in parallel
    const [q, redeem] = await Promise.all([
      quotePooja({ poojaId: pooja.id, mode, pandits }),
      redeemCode ? getActiveRedeemCode(redeemCode) : Promise.resolve(null),
    ]);

    const poojaType = q.mode === "offline" ? "OFFLINE" : "ONLINE";
    const bookingId = `RNT${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const scheduledTime = mapSlotToTime(selectedTimeSlot);

    const baseAmount = q.totalPaise; // exact integer paise
    const { payableAmount, discountAmount } = computeDiscount(baseAmount, redeem?.discountPercent ?? 0);

    const booking = await prisma.booking.create({
      data: {
        bookingId,
        userId: userId || "guest",
        poojaId: Number(q.pooja.id),
        poojaTitle: q.pooja.title,
        poojaType,
        poojaImage: q.pooja.image || null,
        duration: q.pooja.duration || null,
        panditCount: q.pandits,
        // Booking.amount is an Int (rupees). Razorpay still charged the exact paise.
        amount: Math.round(payableAmount / 100),
        originalPrice: Math.round(q.total),
        discount: Math.round(discountAmount / 100),
        redeemCode: redeem?.code || null,
        customerName: userDetails.name,
        customerPhone: userDetails.phone,
        customerEmail: userDetails.email,
        houseNo: userDetails.houseNo || null,
        address: userDetails.address || null,
        landmark: userDetails.landmark || null,
        pinCode: userDetails.pinCode || null,
        scheduledDate: selectedDate,
        scheduledTime,
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
        status: "CONFIRMED",
        paymentStatus: "PAID",
      },
    });

    const realUser = userId && userId !== "guest" ? userId : null;

    // Everything below runs after the response is sent, so the app gets "confirmed" at once.
    after(async () => {
      const tasks = [];

      if (realUser) {
        tasks.push(
          prisma.user
            .update({
              where: { id: realUser },
              data: {
                name: userDetails.name || undefined,
                email: userDetails.email || undefined,
                houseNo: userDetails.houseNo || undefined,
                address: userDetails.address || undefined,
                landmark: userDetails.landmark || undefined,
                pinCode: userDetails.pinCode || undefined,
              },
            })
            .catch((e) => console.error("User update failed (non-fatal):", e.message))
        );
      }

      tasks.push(
        sendBookingConfirmation(booking)
          .then((wa) => {
            if (!wa?.success) console.error("WhatsApp confirmation failed (non-fatal):", wa?.error);
          })
          .catch((e) => console.error("WhatsApp confirmation failed (non-fatal):", e.message))
      );

      tasks.push(
        Promise.resolve(createReminders(booking.id, booking.scheduledDate, booking.scheduledTime)).catch((e) =>
          console.error("Reminder scheduling failed (non-fatal):", e)
        )
      );

      if (redeem) {
        tasks.push(
          creditCommission({
            redeemCode: redeem,
            userId: realUser,
            orderType: "POOJA",
            orderRefId: booking.id,
            originalAmount: baseAmount / 100,
            discountAmount: discountAmount / 100,
          }).catch((e) => console.error("Commission credit failed (non-fatal):", e))
        );
      }

      tasks.push(
        sendNotification({
          userId: realUser,
          type: "BOOKING",
          title: "Booking Confirmed",
          body: `Your booking for "${booking.poojaTitle}" on ${booking.scheduledDate} has been confirmed.`,
          data: { bookingId: booking.bookingId },
        }).catch((e) => console.error("Notification failed:", e))
      );

      await Promise.all(tasks);
    });

    return NextResponse.json({
      success: true,
      message: "Payment verified and booking confirmed",
      booking: {
        id: booking.id,
        bookingId: booking.bookingId,
        poojaTitle: booking.poojaTitle,
        scheduledDate: booking.scheduledDate,
        scheduledTime: booking.scheduledTime,
        amount: booking.amount,
        panditCount: booking.panditCount,
        status: booking.status,
      },
    });
  } catch (error) {
    console.error("Error verifying payment:", error);
    return NextResponse.json(
      { success: false, message: error.message || "Payment verification failed" },
      { status: 500 }
    );
  }
}