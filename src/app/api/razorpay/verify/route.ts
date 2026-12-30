import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import crypto from "crypto"
import { getOrderById, updateOrderStatus, getUserById } from "@/lib/db/d1-client"
import { generateDownloadLink, sendReceiptAndLink } from "@/lib/fulfillment/delivery"

const verifyPaymentSchema = z.object({
  razorpay_payment_id: z.string().min(1),
  razorpay_order_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
  orderId: z.string(), // This is the razorpay order_id that we stored in DB
  email: z.string().email(),
})

export async function POST(request: NextRequest) {
  try {
    const requestBody = await request.json()
    const result = verifyPaymentSchema.safeParse(requestBody)
    if (!result.success) {
      return NextResponse.json({ error: result.error.issues.map(e => e.message).join(', ') }, { status: 400 })
    }

    const { razorpay_payment_id, razorpay_order_id, razorpay_signature, orderId } = result.data

    // Ensure verified Razorpay order matches the order being unlocked
    if (orderId !== razorpay_order_id) {
      return NextResponse.json({ error: "Order ID mismatch" }, { status: 400 })
    }

    // Verify Razorpay signature using constant-time comparison
    const keySecret = process.env.RAZORPAY_KEY_SECRET
    if (!keySecret) {
      return NextResponse.json({ error: "Payment configuration error" }, { status: 500 })
    }

    const body = razorpay_order_id + "|" + razorpay_payment_id
    const expectedSignature = crypto.createHmac("sha256", keySecret).update(body.toString()).digest("hex")

    const expectedBuf = Buffer.from(expectedSignature, "utf8")
    const receivedBuf = Buffer.from(razorpay_signature, "utf8")
    const isAuthentic =
      expectedBuf.length === receivedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, receivedBuf)

    if (!isAuthentic) {
      return NextResponse.json({ error: "Payment verification failed" }, { status: 400 })
    }

    // Verify order exists
    const order = await getOrderById(orderId)

    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 })
    }

    // Fetch the order's actual owner from D1 (never trust client-supplied email)
    const user = await getUserById(order.user_id)

    if (order.status === "paid") {
      // Idempotency: if already paid, return fresh link + tracking code for immediate in-app fulfillment
      let existingLink: string | null = null;
      if (order.track_id) {
        try {
          existingLink = await generateDownloadLink(order.track_id);
        } catch (linkErr) {
          console.error("Idempotent download link generation failed:", linkErr);
        }
      }
      return NextResponse.json({ 
        success: true, 
        message: existingLink
          ? "Order already processed"
          : "Order already processed, but download link could not be generated. Please request a new link.",
        downloadLink: existingLink,
        trackingCode: user?.tracking_code ?? null,
        email: user?.email ?? null,
        orderId,
        trackId: order.track_id,
      });
    }

    // Update order status
    await updateOrderStatus(orderId, "paid", razorpay_payment_id)

    // Fulfillment: generate R2 download link + send email via Resend with tracking code
    let downloadLink: string | null = null;
    let emailSent = false;
    try {
      if (!user) throw new Error("User not found for fulfillment")
      if (!order.track_id) throw new Error("Order has no track_id")

      downloadLink = await generateDownloadLink(order.track_id)
      
      await sendReceiptAndLink(
        user.email,
        user.tracking_code,
        downloadLink,
        order.amount,
        orderId
      )
      emailSent = true;
    } catch (fulfillErr) {
      console.error("Fulfillment Error:", fulfillErr)
      // Even if fulfillment fails initially, payment succeeded. 
      // User can regenerate link using request-link flow.
    }

    const message = downloadLink && emailSent
      ? "Payment verified and link delivered successfully"
      : downloadLink
        ? "Payment verified. Download link is ready, though email delivery failed."
        : "Payment verified, but download link generation failed. Please use request-link or contact support.";

    return NextResponse.json({
      success: true,
      message,
      downloadLink,
      trackingCode: user?.tracking_code ?? null,
      email: user?.email ?? null,
      emailSent,
      orderId,
      trackId: order.track_id,
    })
  } catch (error) {
    console.error("Payment verification error:", error)
    return NextResponse.json({ error: "Payment verification failed" }, { status: 500 })
  }
}
