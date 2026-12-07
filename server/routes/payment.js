const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const Razorpay = require('razorpay');
const Order = require('../models/Order');
const PaymentDraft = require('../models/PaymentDraft');
const User = require('../models/User');
const WebhookEvent = require('../models/WebhookEvent');
const securityConfig = require('../config/securityConfig');
const { auth, optionalAuth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const {
  paymentCreateLimiter,
  paymentVerifyLimiter,
  webhookLimiter,
  adminLimiter,
  createConcurrencyLimiter
} = require('../middleware/rateLimiter');
const { getEffectiveAvailableStock } = require('../controllers/orderController');
const {
  deductOrderStockAtomically,
  rollbackStockDeduction,
  restoreOrderItemsAtomically
} = require('../utils/inventoryManager');
const {
  validateCustomerPayload,
  buildVerifiedOrderPricing
} = require('../utils/orderPricing');
const { assessOrderRisk, verifyTurnstileToken } = require('../utils/riskEngine');
const { maskPhone } = require('../utils/securityHelpers');
const { logAudit } = require('../utils/auditLogger');

/**
 * Helper to obtain Razorpay client (supports test-harness override via app.get('razorpayClient')).
 */
function getRazorpayInstance(req) {
  const override = req?.app?.get?.('razorpayClient');
  if (override) return override;
  const key_id = process.env.RAZORPAY_KEY_ID;
  const key_secret = process.env.RAZORPAY_KEY_SECRET;
  if (!key_id || !key_secret) return null;
  return new Razorpay({ key_id, key_secret });
}

function buildSoldOutOrderResponse(existingOrder, paymentIdFallback = '') {
  const amt = Math.round(((Number(existingOrder.totalAmount) || 0) + (Number(existingOrder.shippingCharge) || 0)) * 100) / 100;
  return {
    success: false,
    isOutOfStock: true,
    autoRefunded: ['refund_processing', 'refunded'].includes(existingOrder.paymentStatus),
    refundId: existingOrder.paymentDetails?.refundId || undefined,
    paymentId: existingOrder.paymentDetails?.razorpayPaymentId || paymentIdFallback,
    razorpayOrderId: existingOrder.orderId,
    amountInr: amt,
    refundDays: '5–7 business days',
    order: existingOrder,
    message: existingOrder.cancellationReason || 'This item sold out during concurrent checkout and has been auto-refunded.'
  };
}

async function recordSoldOutAutoRefundOrder({
  draft,
  razorpayOrderId,
  razorpayPaymentId,
  refundId = '',
  refundStatus = 'pending',
  amountInr = 0,
  autoRefunded = false,
  ip = '',
  userAgent = ''
}) {
  if (!draft) return null;
  try {
    const existing = await Order.findOne({
      $or: [
        { orderId: razorpayOrderId },
        ...(razorpayPaymentId ? [{ 'paymentDetails.razorpayPaymentId': razorpayPaymentId }] : [])
      ]
    });
    if (existing) return existing;

    const noteText = autoRefunded
      ? `[Sold Out • Auto-Refund] Last piece sold out during concurrent checkout. Refund ${refundId || 'initiated'} for INR ${amountInr} (5–7 business days).`
      : `[Sold Out • Refund Pending] Last piece sold out during concurrent checkout. Payment ${razorpayPaymentId} requires manual refund check.`;

    return await Order.create({
      orderId: razorpayOrderId,
      items: draft.items,
      customer: draft.customer,
      user: draft.user,
      totalAmount: draft.totalAmount,
      shippingCharge: draft.shippingCharge,
      gstRate: draft.gstRate || 0,
      gstAmount: draft.gstAmount || 0,
      status: 'cancelled',
      soldOutAutoRefund: true,
      stockRestored: true, // Stock was never deducted for this losing concurrent attempt
      cancellationReason: 'Item sold out during concurrent checkout before order confirmation.',
      paymentStatus: autoRefunded ? 'refund_processing' : 'paid',
      paidAt: new Date(),
      paymentNotes: noteText,
      paymentMethod: 'razorpay',
      paymentDetails: {
        razorpayOrderId,
        razorpayPaymentId,
        refundId: refundId || '',
        refundAmount: autoRefunded ? amountInr : 0,
        refundStatus: autoRefunded ? refundStatus || 'processed' : 'pending',
        refundedAt: autoRefunded ? new Date() : undefined
      },
      tracking: {
        statusHistory: [
          {
            status: 'cancelled',
            message: autoRefunded
              ? `Item sold out moments before confirmation. Automatic full refund (${refundId || 'initiated'}) started — expected in 5–7 business days.`
              : 'Item sold out moments before confirmation. Refund pending support verification.',
            location: 'System Auto-Refund',
            timestamp: new Date()
          }
        ]
      },
      securityAudit: {
        ipAddress: String(ip || '').slice(0, 64),
        userAgent: String(userAgent || '').slice(0, 250),
        addressFingerprint: draft.addressFingerprint || ''
      }
    });
  } catch (err) {
    console.warn('[Auto-Refund Order Record Warning]:', err?.message || err);
    return null;
  }
}

async function attemptOutOfStockAutoRefund({
  req,
  razorpay,
  razorpayPaymentId,
  razorpayOrderId,
  amountPaise,
  draft
}) {
  if (!razorpay || !razorpayPaymentId || !amountPaise) {
    return { refunded: false, refundId: '', order: null };
  }
  const amountInr = Math.round(Number(amountPaise)) / 100;
  try {
    const refund = await razorpay.payments.refund(razorpayPaymentId, {
      amount: Number(amountPaise),
      notes: {
        razorpayOrderId,
        reason: 'Automatic refund: item sold out during concurrent checkout'
      }
    });
    const refundId = refund?.id || '';
    if (draft) {
      draft.razorpayPaymentId = razorpayPaymentId;
      draft.failureReason = `${draft.failureReason || 'Out of stock'} | Auto-refund ${refundId || 'initiated'}`;
      await draft.save().catch(() => {});
    }
    const orderRecord = await recordSoldOutAutoRefundOrder({
      draft,
      razorpayOrderId,
      razorpayPaymentId,
      refundId,
      refundStatus: refund?.status || 'processed',
      amountInr,
      autoRefunded: true,
      ip: req?.ip || req?.socket?.remoteAddress || '',
      userAgent: req?.headers?.['user-agent'] || ''
    });

    await logAudit({
      req,
      action: 'PAYMENT_OUT_OF_STOCK_AUTO_REFUND',
      targetType: 'payment',
      targetId: razorpayOrderId,
      status: 'success',
      details: { razorpayPaymentId, refundId, amountPaise: Number(amountPaise) }
    }).catch(() => {});

    if (draft?.customer?.email) {
      const { sendAutoRefundOutOfStockEmail } = require('../utils/emailService');
      sendAutoRefundOutOfStockEmail({
        to: draft.customer.email,
        customerName: draft.customer.name,
        customerPhone: draft.customer.phone,
        items: draft.items || [],
        amountInr,
        razorpayOrderId,
        razorpayPaymentId,
        refundId,
        autoRefunded: true
      }).catch((mailErr) => {
        console.error('⚠️ Auto-refund email failed:', mailErr?.message || mailErr);
      });
    }

    return { refunded: true, refundId, order: orderRecord };
  } catch (err) {
    console.error('[Auto-Refund Error] Concurrent stock-out refund failed:', err?.message || err);
    const orderRecord = await recordSoldOutAutoRefundOrder({
      draft,
      razorpayOrderId,
      razorpayPaymentId,
      refundId: '',
      refundStatus: 'failed',
      amountInr,
      autoRefunded: false,
      ip: req?.ip || req?.socket?.remoteAddress || '',
      userAgent: req?.headers?.['user-agent'] || ''
    });

    await logAudit({
      req,
      action: 'PAYMENT_OUT_OF_STOCK_REFUND_FAILED',
      targetType: 'payment',
      targetId: razorpayOrderId,
      status: 'failed',
      details: { razorpayPaymentId, error: err?.message || 'Refund failed' }
    }).catch(() => {});

    if (draft?.customer?.email) {
      const { sendAutoRefundOutOfStockEmail } = require('../utils/emailService');
      sendAutoRefundOutOfStockEmail({
        to: draft.customer.email,
        customerName: draft.customer.name,
        customerPhone: draft.customer.phone,
        items: draft.items || [],
        amountInr,
        razorpayOrderId,
        razorpayPaymentId,
        refundId: '',
        autoRefunded: false
      }).catch((mailErr) => {
        console.error('⚠️ Refund failure notification email failed:', mailErr?.message || mailErr);
      });
    }

    return { refunded: false, refundId: '', order: orderRecord };
  }
}

/**
 * Shared atomic order finalization helper for both /verify and webhook (payment.captured/order.paid).
 * Caller must already hold the atomic PaymentDraft lock (status === 'processing').
 */
async function finalizeOnlineOrderFromDraft({
  draft,
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  ip = '',
  userAgent = '',
  reqUser = null
}) {
  const deduction = await deductOrderStockAtomically(draft.items);
  if (!deduction.success) {
    draft.status = 'failed';
    draft.failureReason = deduction.error;
    await draft.save();
    return {
      ok: false,
      status: 409,
      isOutOfStock: true,
      failedItem: deduction.failedItem,
      message:
        deduction.error ||
        'This item was just purchased by another shopper and is now out of stock. If payment was debited, Razorpay will refund it automatically.'
    };
  }

  let order;
  try {
    order = await Order.create({
      orderId: razorpayOrderId,
      items: draft.items,
      customer: draft.customer,
      user: draft.user,
      totalAmount: draft.totalAmount,
      shippingCharge: draft.shippingCharge,
      gstRate: draft.gstRate || 0,
      gstAmount: draft.gstAmount || 0,
      status: 'order_received',
      paymentStatus: 'paid',
      paidAt: new Date(),
      paymentMethod: 'razorpay',
      paymentDetails: {
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature
      },
      tracking: {
        statusHistory: [
          {
            status: 'order_received',
            message: 'Order placed & payment verified.',
            location: 'Boutique Showroom',
            timestamp: new Date()
          }
        ]
      },
      securityAudit: {
        ipAddress: String(ip || '').slice(0, 64),
        userAgent: String(userAgent || '').slice(0, 250),
        addressFingerprint: draft.addressFingerprint || ''
      }
    });
  } catch (orderErr) {
    await rollbackStockDeduction(deduction.deductedItems).catch(() => {});
    // Handle idempotent duplicate if created simultaneously by rare race
    if (orderErr.code === 11000) {
      const existing = await Order.findOne({
        $or: [
          { orderId: razorpayOrderId },
          { 'paymentDetails.razorpayPaymentId': razorpayPaymentId }
        ]
      });
      if (existing) {
        draft.status = 'completed';
        draft.razorpayPaymentId = razorpayPaymentId;
        await draft.save();
        return { ok: true, order: existing, duplicate: true };
      }
    }
    // Release processing lock back to pending so a retry can recover cleanly
    await PaymentDraft.updateOne(
      { _id: draft._id, status: 'processing' },
      { $set: { status: 'pending' } }
    ).catch(() => {});
    throw orderErr;
  }

  const cartUserId = order.user || draft.user || (reqUser ? reqUser._id : null);
  if (cartUserId) {
    await User.findByIdAndUpdate(cartUserId, { $set: { cart: [] } }).catch(() => {});
  }
  if (reqUser?._id && reqUser._id.toString() !== cartUserId?.toString()) {
    await User.findByIdAndUpdate(reqUser._id, { $set: { cart: [] } }).catch(() => {});
  }

  draft.status = 'completed';
  draft.razorpayPaymentId = razorpayPaymentId;
  await draft.save();

  if (draft.user && draft.saveAddress) {
    try {
      const userDoc = await User.findById(draft.user);
      if (userDoc) {
        if (!userDoc.phone && draft.customer.phone) userDoc.phone = draft.customer.phone;
        if (draft.customer.secondaryPhone) userDoc.secondaryPhone = draft.customer.secondaryPhone;
        if (draft.customer.gstNumber) userDoc.gstNumber = draft.customer.gstNumber;

        const cleanStreet = draft.customer.address.street.trim();
        const cleanPincode = draft.customer.address.pincode.trim();
        const cleanCity = draft.customer.address.city.trim();
        const cleanState = draft.customer.address.state.trim();

        const existingIdx = userDoc.savedAddresses.findIndex(
          (a) => a.street?.toLowerCase() === cleanStreet.toLowerCase() && a.pincode === cleanPincode
        );

        if (existingIdx >= 0) {
          userDoc.savedAddresses[existingIdx].city = cleanCity;
          userDoc.savedAddresses[existingIdx].state = cleanState;
          userDoc.savedAddresses[existingIdx].phone = draft.customer.phone;
          userDoc.savedAddresses[existingIdx].secondaryPhone = draft.customer.secondaryPhone || '';
          userDoc.savedAddresses[existingIdx].gstNumber = draft.customer.gstNumber || '';
        } else {
          userDoc.savedAddresses.push({
            label: 'Home',
            street: cleanStreet,
            city: cleanCity,
            state: cleanState,
            pincode: cleanPincode,
            phone: draft.customer.phone,
            secondaryPhone: draft.customer.secondaryPhone || '',
            gstNumber: draft.customer.gstNumber || '',
            isDefault: userDoc.savedAddresses.length === 0
          });
        }
        await userDoc.save();
      }
    } catch (profErr) {
      console.warn('Could not sync user profile address:', profErr.message);
    }
  }

  // Automatically dispatch Order Confirmation + Official Tax Invoice PDF email (non-blocking)
  try {
    const { sendOrderConfirmationEmail } = require('../utils/emailService');
    sendOrderConfirmationEmail({ order }).catch((mailErr) => {
      console.error(`⚠️ Order confirmation email failed for Razorpay order #${order.orderId}:`, mailErr?.message || mailErr);
    });
  } catch (mailErr) {
    console.warn('Could not dispatch Razorpay order confirmation email:', mailErr.message);
  }

  return { ok: true, order };
}

// @desc    Get public Razorpay Key ID
// @route   GET /api/payment/razorpay-key
router.get('/razorpay-key', (req, res) => {
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || '';
  res.json({
    keyId,
    isConfigured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)
  });
});

// @desc    Create Razorpay Order (Draft session - NO order placed until verified payment)
// @route   POST /api/payment/create-order
router.post(
  '/create-order',
  paymentCreateLimiter,
  createConcurrencyLimiter({ name: 'pay-create', maxConcurrent: 2 }),
  optionalAuth,
  async (req, res, next) => {
    try {
      const { items, customer: rawCustomer, sessionId, saveAddress, captchaToken, idempotencyKey } = req.body;

      const custValidation = validateCustomerPayload(rawCustomer);
      if (!custValidation.ok) {
        return res.status(custValidation.status).json({ message: custValidation.message });
      }
      const { customer, phoneInfo, addressInfo } = custValidation;

      if (req.user && req.user.isVerified === false && req.user.role !== 'admin') {
        return res.status(403).json({
          message: 'Please verify your email address before proceeding to payment.'
        });
      }

      const razorpay = getRazorpayInstance(req);
      if (!razorpay) {
        return res.status(400).json({
          message: 'Razorpay payment gateway is not configured on the server.'
        });
      }

      // Server-side authoritative pricing & active/stock verification
      const pricing = await buildVerifiedOrderPricing({
        items,
        sessionId,
        getEffectiveAvailableStock,
        requireCodEligible: false
      });
      if (!pricing.ok) {
        return res.status(pricing.status).json({
          message: pricing.message,
          ...(pricing.isOutOfStock ? { isOutOfStock: true, available: pricing.available } : {})
        });
      }

      const {
        orderItems,
        totalAmount,
        shippingCharge,
        gstRate: effectiveGstRate,
        gstAmount: totalGstAmount,
        grandTotalPaise,
        totalQuantity
      } = pricing;

      if (grandTotalPaise <= 0) {
        return res.status(400).json({ message: 'Invalid payment amount' });
      }

      // Idempotency deduplication: reuse an active pending PaymentDraft matching key + amount + owner
      const cleanIdempotencyKey = String(idempotencyKey || '').trim().slice(0, 128);
      if (cleanIdempotencyKey.length >= 8) {
        const existingDraft = await PaymentDraft.findOne({
          idempotencyKey: cleanIdempotencyKey,
          status: 'pending',
          grandTotalPaise
        }).lean();
        if (existingDraft && (!req.user || !existingDraft.user || String(existingDraft.user) === String(req.user._id))) {
          return res.json({
            success: true,
            reusedDraft: true,
            razorpayOrderId: existingDraft.razorpayOrderId,
            amount: existingDraft.grandTotalPaise,
            currency: 'INR',
            keyId: process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || 'rzp_test_configured',
            customer: {
              name: existingDraft.customer?.name || customer.name,
              phone: existingDraft.customer?.phone || phoneInfo.phone10,
              email: existingDraft.customer?.email || customer.email
            }
          });
        }
      }

      // Evaluate account/contact blocks & high-risk CAPTCHA requirement
      const risk = await assessOrderRisk({
        phone10: phoneInfo.phone10,
        email: customer.email,
        addressFingerprint: addressInfo.fingerprint,
        pincode: addressInfo.pincode,
        totalAmount,
        totalQuantity,
        paymentMethod: 'razorpay',
        user: req.user,
        codEligibleAllItems: true
      });

      if (risk.blocked) {
        await logAudit({
          req,
          action: 'RAZORPAY_CREATE_BLOCKED_RISK',
          targetType: 'payment',
          status: 'blocked',
          details: { phone: maskPhone(phoneInfo.phone10), score: risk.score }
        });
        return res.status(403).json({ message: risk.blockReason });
      }

      if (risk.requiresCaptcha) {
        const captchaCheck = await verifyTurnstileToken(captchaToken, req.ip);
        if (!captchaCheck.ok) {
          return res.status(403).json({
            requiresCaptcha: true,
            siteKey: securityConfig.captcha.siteKey,
            message: captchaCheck.reason || 'Please complete the CAPTCHA verification to continue.'
          });
        }
      }

      const cleanReceipt = `rcpt_${Date.now().toString().slice(-6)}_${crypto.randomBytes(3).toString('hex')}`;
      const options = {
        amount: grandTotalPaise,
        currency: 'INR',
        receipt: cleanReceipt,
        notes: {
          customerName: customer.name,
          customerPhone: phoneInfo.phone10,
          customerEmail: customer.email,
          sessionId: String(sessionId || '').slice(0, 64)
        }
      };

      const razorpayOrder = await razorpay.orders.create(options);

      let orderUserId = req.user ? req.user._id : null;
      if (!orderUserId) {
        // Link only to verified email owners (never trust unverified phone numbers)
        const matchUser = await User.findOne({
          email: customer.email,
          isVerified: true
        }).select('_id').lean();
        if (matchUser) orderUserId = matchUser._id;
      }

      await PaymentDraft.create({
        razorpayOrderId: razorpayOrder.id,
        items: orderItems,
        customer,
        user: orderUserId,
        totalAmount,
        shippingCharge,
        gstRate: effectiveGstRate,
        gstAmount: totalGstAmount,
        grandTotalPaise,
        sessionId: String(sessionId || '').slice(0, 64),
        idempotencyKey: cleanIdempotencyKey,
        addressFingerprint: addressInfo.fingerprint,
        saveAddress: Boolean(saveAddress),
        status: 'pending'
      });

      res.json({
        success: true,
        razorpayOrderId: razorpayOrder.id,
        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency,
        keyId: process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || 'rzp_test_configured',
        customer: {
          name: customer.name,
          phone: phoneInfo.phone10,
          email: customer.email
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

// @desc    Cryptographically verify payment & place confirmed order (atomic lock against concurrent webhook)
// @route   POST /api/payment/verify
router.post(
  '/verify',
  paymentVerifyLimiter,
  createConcurrencyLimiter({ name: 'pay-verify', maxConcurrent: 2 }),
  optionalAuth,
  async (req, res, next) => {
    try {
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({
          success: false,
          message: 'Missing required Razorpay payment verification fields.'
        });
      }

      const key_secret = process.env.RAZORPAY_KEY_SECRET;
      if (!key_secret) {
        return res.status(500).json({
          success: false,
          message: 'Payment gateway verification secret is not configured.'
        });
      }

      // 1. Constant-time HMAC-SHA256 verification
      const expectedSignature = crypto
        .createHmac('sha256', key_secret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');

      const expectedBuf = Buffer.from(expectedSignature, 'utf8');
      const actualBuf = Buffer.from(String(razorpay_signature), 'utf8');
      if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
        await logAudit({
          req,
          action: 'PAYMENT_VERIFY_INVALID_SIG',
          targetType: 'payment',
          targetId: razorpay_order_id,
          status: 'blocked'
        });
        return res.status(400).json({
          success: false,
          message: 'Payment verification failed: Cryptographic signature mismatch.'
        });
      }

      // 2. Anti-replay: Ensure this paymentId hasn't already paid for any order, nor has orderId been confirmed
      const existingByPayment = await Order.findOne({ 'paymentDetails.razorpayPaymentId': razorpay_payment_id }).lean();
      if (existingByPayment) {
        if (existingByPayment.orderId !== razorpay_order_id) {
          await logAudit({
            req,
            action: 'PAYMENT_REUSE_BLOCKED',
            targetType: 'payment',
            targetId: razorpay_payment_id,
            status: 'blocked'
          });
          return res.status(409).json({
            success: false,
            message: 'This payment transaction is already bound to another order.'
          });
        }
        if (existingByPayment.soldOutAutoRefund) {
          return res.status(409).json(buildSoldOutOrderResponse(existingByPayment, razorpay_payment_id));
        }
        return res.json({
          success: true,
          message: 'Order already confirmed for this payment.',
          order: existingByPayment
        });
      }

      const existingByOrder = await Order.findOne({
        $or: [
          { orderId: razorpay_order_id },
          { 'paymentDetails.razorpayOrderId': razorpay_order_id }
        ]
      }).lean();
      if (existingByOrder) {
        if (existingByOrder.soldOutAutoRefund) {
          return res.status(409).json(buildSoldOutOrderResponse(existingByOrder, razorpay_payment_id));
        }
        return res.json({
          success: true,
          message: 'Order already confirmed for this payment.',
          order: existingByOrder
        });
      }

      // 3. Server-to-server Razorpay Payment API fetch check
      const razorpay = getRazorpayInstance(req);
      if (!razorpay) {
        return res.status(500).json({ success: false, message: 'Razorpay gateway not initialized' });
      }

      const payment = await razorpay.payments.fetch(razorpay_payment_id);
      if (!payment || payment.order_id !== razorpay_order_id) {
        return res.status(400).json({
          success: false,
          message: 'Payment record does not match the Razorpay order reference.'
        });
      }
      if (payment.status !== 'captured' && payment.status !== 'authorized') {
        return res.status(400).json({
          success: false,
          message: `Payment is not in successful status (current: ${payment.status}).`
        });
      }
      if (payment.currency !== 'INR') {
        return res.status(400).json({ success: false, message: 'Invalid payment currency.' });
      }

      // 4. Acquire atomic lock on pending (or stale >2m crashed processing) PaymentDraft
      const staleProcessingCutoff = new Date(Date.now() - 2 * 60 * 1000);
      const draft = await PaymentDraft.findOneAndUpdate(
        {
          razorpayOrderId: razorpay_order_id,
          $or: [
            { status: 'pending' },
            { status: 'processing', processingStartedAt: { $lt: staleProcessingCutoff } }
          ]
        },
        { $set: { status: 'processing', processingStartedAt: new Date() } },
        { new: true }
      );

      if (!draft) {
        // Check if another concurrent handler already completed it
        const settled = await Order.findOne({ orderId: razorpay_order_id }).lean();
        if (settled) {
          if (settled.soldOutAutoRefund) {
            return res.status(409).json(buildSoldOutOrderResponse(settled, razorpay_payment_id));
          }
          return res.json({
            success: true,
            message: 'Order already confirmed for this payment.',
            order: settled
          });
        }
        const inProgress = await PaymentDraft.findOne({ razorpayOrderId: razorpay_order_id }).lean();
        if (inProgress?.status === 'processing') {
          return res.status(409).json({
            success: false,
            message: 'Payment confirmation is currently being finalized. Please refresh your orders in a moment.'
          });
        }
        return res.status(404).json({
          success: false,
          message: 'Payment draft session expired or not found.'
        });
      }

      // 5. Strict Amount Parity Check
      if (Number(payment.amount) !== Number(draft.grandTotalPaise)) {
        await PaymentDraft.updateOne(
          { _id: draft._id },
          { $set: { status: 'failed', failureReason: 'Amount mismatch' } }
        );
        await logAudit({
          req,
          action: 'PAYMENT_AMOUNT_MISMATCH',
          targetType: 'payment',
          targetId: razorpay_order_id,
          status: 'blocked',
          details: { paidPaise: payment.amount, expectedPaise: draft.grandTotalPaise }
        });
        return res.status(400).json({
          success: false,
          message: 'Security validation failed: Payment amount does not match order value.'
        });
      }

      const finalized = await finalizeOnlineOrderFromDraft({
        draft,
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
        ip: req.ip || req.socket?.remoteAddress || '',
        userAgent: req.headers['user-agent'] || '',
        reqUser: req.user
      });

      if (!finalized.ok) {
        let refundResult = { refunded: false, refundId: '' };
        if (finalized.isOutOfStock && payment.status === 'captured') {
          refundResult = await attemptOutOfStockAutoRefund({
            req,
            razorpay,
            razorpayPaymentId: razorpay_payment_id,
            razorpayOrderId: razorpay_order_id,
            amountPaise: Number(payment.amount || draft.grandTotalPaise),
            draft
          });
        }
        const message = finalized.isOutOfStock
          ? refundResult.refunded
            ? `Sorry, the last piece sold out moments ago before your order could be confirmed. An automatic full refund (${refundResult.refundId}) has been initiated to your original payment method (typically reflects in 5–7 business days).`
            : `Sorry, the last piece sold out moments ago before your order could be confirmed. If money was debited, contact support with Payment ID ${razorpay_payment_id} for an immediate refund.`
          : finalized.message;
        const paidPaise = Number(payment.amount || draft.grandTotalPaise || 0);
        return res.status(finalized.status || 409).json({
          success: false,
          isOutOfStock: finalized.isOutOfStock,
          failedItem: finalized.failedItem,
          autoRefunded: refundResult.refunded,
          refundId: refundResult.refundId || undefined,
          paymentId: razorpay_payment_id,
          razorpayOrderId: razorpay_order_id,
          amountInr: Math.round(paidPaise) / 100,
          refundDays: '5–7 business days',
          message
        });
      }

      const order = finalized.order;
      return res.json({
        success: true,
        message: 'Payment verified successfully. Order placed and received at store.',
        order: {
          orderId: order.orderId,
          status: order.status,
          paymentStatus: order.paymentStatus,
          paymentMethod: order.paymentMethod,
          totalAmount: order.totalAmount,
          shippingCharge: order.shippingCharge,
          customer: order.customer,
          paymentDetails: {
            razorpayOrderId: order.paymentDetails?.razorpayOrderId,
            razorpayPaymentId: order.paymentDetails?.razorpayPaymentId
          }
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

// @desc    Report Payment Failure / Cancellation (Ownership verified; NO ORDER PLACED)
// @route   POST /api/payment/failure
router.post('/failure', paymentVerifyLimiter, optionalAuth, async (req, res, next) => {
  try {
    const { razorpayOrderId, sessionId, errorReason } = req.body;
    if (razorpayOrderId) {
      const draft = await PaymentDraft.findOne({ razorpayOrderId, status: 'pending' });
      if (draft) {
        const isOwner =
          (req.user && draft.user && req.user._id.toString() === draft.user.toString()) ||
          (sessionId && draft.sessionId && sessionId === draft.sessionId);
        if (isOwner) {
          draft.status = 'failed';
          draft.failureReason = String(errorReason || 'Cancelled by shopper').slice(0, 200);
          await draft.save();
        }
      }
    }
    res.json({ success: true, message: 'Payment cancellation recorded. No order was placed.' });
  } catch (error) {
    next(error);
  }
});

// @desc    Admin-only Refund Trigger Endpoint (never callable by non-admin shoppers)
// @route   POST /api/payment/admin/refund/:orderId
router.post('/admin/refund/:orderId', auth, admin, adminLimiter, async (req, res, next) => {
  try {
    const cleanId = (req.params.orderId || '').trim();
    const order = await Order.findOne({
      $or: [
        { orderId: cleanId },
        { orderId: cleanId.toUpperCase() }
      ]
    });
    if (!order) return res.status(404).json({ message: 'Order not found.' });
    if (order.paymentMethod !== 'razorpay' || !order.paymentDetails?.razorpayPaymentId) {
      return res.status(400).json({ message: 'Online Razorpay payment reference missing for refund.' });
    }

    const maxPaise = Math.round((Number(order.totalAmount) + Number(order.shippingCharge || 0)) * 100);
    const alreadyRefundedPaise = Math.round((Number(order.paymentDetails?.refundAmount) || 0) * 100);
    const remainingPaise = Math.max(0, maxPaise - alreadyRefundedPaise);

    if (order.paymentStatus === 'refunded' || remainingPaise <= 0) {
      return res.status(409).json({ message: 'Order has already been fully refunded.' });
    }

    const razorpay = getRazorpayInstance(req);
    if (!razorpay) return res.status(500).json({ message: 'Razorpay gateway not initialized.' });

    const requestedPaise = req.body.amountPaise ? Number.parseInt(req.body.amountPaise, 10) : remainingPaise;
    if (!Number.isInteger(requestedPaise) || requestedPaise <= 0 || requestedPaise > remainingPaise) {
      return res.status(400).json({ message: `Invalid refund amount. Maximum refundable is INR ${(remainingPaise / 100).toFixed(2)}.` });
    }

    const refund = await razorpay.payments.refund(order.paymentDetails.razorpayPaymentId, {
      amount: requestedPaise,
      notes: {
        orderId: order.orderId,
        reason: String(req.body.reason || 'Admin initiated refund').slice(0, 120)
      }
    });

    const newTotalRefundedPaise = alreadyRefundedPaise + requestedPaise;
    const isFullRefund = newTotalRefundedPaise >= maxPaise;
    const shouldCancelOrder = isFullRefund || req.body.cancelOrder === true;

    order.paymentStatus = 'refund_processing';
    order.paymentDetails.refundId = refund.id || '';
    order.paymentDetails.refundAmount = Math.round(newTotalRefundedPaise) / 100;
    order.paymentDetails.refundStatus = refund.status || 'processed';
    order.paymentDetails.refundedAt = new Date();
    const adminRefundNote = `[Admin Refund] Initiated INR ${(requestedPaise / 100).toLocaleString('en-IN')} (${refund.id || 'N/A'}).${isFullRefund ? ' Full refund.' : ' Partial refund.'}`;
    order.paymentNotes = order.paymentNotes ? `${order.paymentNotes}\n${adminRefundNote}` : adminRefundNote;

    if (shouldCancelOrder && !order.stockRestored && ['pending', 'yet_to_move', 'order_received', 'confirmed'].includes(order.status)) {
      order.status = 'cancelled';
      order.stockRestored = true;
      await order.save();
      await restoreOrderItemsAtomically(order.items);
    } else {
      await order.save();
    }

    await logAudit({
      req,
      action: 'ADMIN_PAYMENT_REFUND',
      targetType: 'order',
      targetId: order.orderId,
      details: { refundId: refund.id, refundAmountInr: requestedPaise / 100 }
    });

    res.json({ success: true, refund, order });
  } catch (error) {
    next(error);
  }
});

// @desc    Razorpay Webhook for asynchronous server-to-server confirmation (fail-closed signature + replay protection)
// @route   POST /api/payment/webhook
router.post('/webhook', webhookLimiter, async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers['x-razorpay-signature'];

    // Fail-closed: NEVER accept unsigned or unconfigured webhooks in any environment
    if (!secret) {
      console.error('[SECURITY ALERT] Webhook rejected: RAZORPAY_WEBHOOK_SECRET is not configured.');
      return res.status(500).send('Webhook secret not configured on server.');
    }
    if (!signature) {
      return res.status(400).send('Missing x-razorpay-signature header');
    }

    const rawPayload = req.rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(rawPayload)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSignature, 'utf8');
    const actualBuf = Buffer.from(String(signature), 'utf8');

    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      await logAudit({
        req,
        action: 'WEBHOOK_INVALID_SIGNATURE',
        targetType: 'webhook',
        status: 'blocked'
      });
      return res.status(400).send('Invalid webhook signature');
    }

    const payload = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const event = payload?.event || 'unknown';
    const paymentEntity = payload?.payload?.payment?.entity;
    const refundEntity = payload?.payload?.refund?.entity;

    // Webhook Replay & Idempotency Guard
    const eventId =
      req.headers['x-razorpay-event-id'] ||
      payload?.id ||
      `${event}:${paymentEntity?.id || refundEntity?.id || crypto.createHash('sha256').update(rawPayload).digest('hex')}`;

    try {
      await WebhookEvent.create({
        provider: 'razorpay',
        eventId: String(eventId),
        eventType: event,
        paymentId: paymentEntity?.id || refundEntity?.payment_id || '',
        razorpayOrderId: paymentEntity?.order_id || '',
        status: 'processing'
      });
    } catch (dupErr) {
      if (dupErr.code === 11000) {
        return res.json({ status: 'ok', duplicate: true });
      }
      throw dupErr;
    }

    if (event === 'payment.captured' || event === 'order.paid') {
      const razorpayOrderId = paymentEntity?.order_id;
      const razorpayPaymentId = paymentEntity?.id;

      if (razorpayOrderId && razorpayPaymentId) {
        if (paymentEntity.currency && paymentEntity.currency !== 'INR') {
          await WebhookEvent.updateOne({ provider: 'razorpay', eventId }, { status: 'ignored' });
          return res.status(400).send('Invalid currency');
        }
        if (paymentEntity.status && paymentEntity.status !== 'captured' && paymentEntity.status !== 'authorized') {
          await WebhookEvent.updateOne({ provider: 'razorpay', eventId }, { status: 'ignored' });
          return res.status(400).send('Invalid payment status');
        }

        const existingByPayment = await Order.findOne({ 'paymentDetails.razorpayPaymentId': razorpayPaymentId }).lean();
        if (existingByPayment && existingByPayment.orderId !== razorpayOrderId) {
          await WebhookEvent.updateOne({ provider: 'razorpay', eventId }, { status: 'failed' });
          return res.status(409).send('Payment reuse rejected');
        }

        const existingOrder = await Order.findOne({
          $or: [
            { 'paymentDetails.razorpayPaymentId': razorpayPaymentId },
            { orderId: razorpayOrderId },
            { 'paymentDetails.razorpayOrderId': razorpayOrderId }
          ]
        }).lean();

        if (!existingOrder) {
          const staleProcessingCutoff = new Date(Date.now() - 2 * 60 * 1000);
          const draft = await PaymentDraft.findOneAndUpdate(
            {
              razorpayOrderId,
              $or: [
                { status: 'pending' },
                { status: 'processing', processingStartedAt: { $lt: staleProcessingCutoff } }
              ]
            },
            { $set: { status: 'processing', processingStartedAt: new Date() } },
            { new: true }
          );

          if (draft) {
            if (paymentEntity.amount && Number(paymentEntity.amount) !== Number(draft.grandTotalPaise)) {
              draft.status = 'failed';
              draft.failureReason = 'Amount mismatch detected in webhook';
              await draft.save();
              await WebhookEvent.updateOne({ provider: 'razorpay', eventId }, { status: 'failed' });
              return res.status(400).send('Amount mismatch');
            }

            const finalized = await finalizeOnlineOrderFromDraft({
              draft,
              razorpayOrderId,
              razorpayPaymentId,
              razorpaySignature: 'webhook_verified',
              ip: req.ip || req.socket?.remoteAddress || '',
              userAgent: 'Razorpay-Webhook'
            });
            if (!finalized.ok) {
              let refundResult = { refunded: false, refundId: '' };
              if (finalized.isOutOfStock && (paymentEntity?.status === 'captured' || event === 'order.paid')) {
                const razorpay = getRazorpayInstance(req);
                refundResult = await attemptOutOfStockAutoRefund({
                  req,
                  razorpay,
                  razorpayPaymentId,
                  razorpayOrderId,
                  amountPaise: Number(paymentEntity?.amount || draft.grandTotalPaise),
                  draft
                });
              }
              await WebhookEvent.updateOne({ provider: 'razorpay', eventId }, { status: 'failed' });
              return res.json({ status: 'ok', warning: 'stock_exhausted', autoRefunded: refundResult.refunded, refundId: refundResult.refundId || undefined });
            }
          }
        }
      }
    }

    if (event === 'payment.failed') {
      const razorpayOrderId = paymentEntity?.order_id;
      if (razorpayOrderId) {
        await PaymentDraft.updateOne(
          { razorpayOrderId, status: 'pending' },
          {
            $set: {
              status: 'failed',
              failureReason: String(paymentEntity?.error_description || 'Payment failed').slice(0, 200)
            }
          }
        );
      }
    }

    if (event === 'refund.processed' || event === 'refund.created' || event === 'payment.refunded') {
      const paymentId = refundEntity?.payment_id || paymentEntity?.id;
      const razorpayOrderId = paymentEntity?.order_id;
      const refundId = refundEntity?.id || '';
      const refundAmountPaise = refundEntity?.amount || paymentEntity?.amount_refunded || 0;
      const refundAmountRs = refundAmountPaise > 0 ? refundAmountPaise / 100 : 0;
      const refundArn = refundEntity?.acquirer_data?.arn || '';
      const rawRefundStatus = refundEntity?.status || paymentEntity?.refund_status || '';
      const targetPaymentStatus = rawRefundStatus === 'processed' ? 'refunded' : 'refund_processing';

      if (paymentId || razorpayOrderId) {
        const order = await Order.findOne({
          $or: [
            ...(paymentId ? [{ 'paymentDetails.razorpayPaymentId': paymentId }] : []),
            ...(razorpayOrderId ? [{ 'paymentDetails.razorpayOrderId': razorpayOrderId }] : [])
          ]
        });

        if (order) {
          const orderGrandPaise = Math.round((Number(order.totalAmount || 0) + Number(order.shippingCharge || 0)) * 100);
          const totalRefundedPaise = Number(paymentEntity?.amount_refunded || refundAmountPaise || 0);
          const isFullRefund = orderGrandPaise > 0 && totalRefundedPaise >= orderGrandPaise;

          order.paymentStatus = targetPaymentStatus;
          if (!order.paymentDetails) order.paymentDetails = {};
          if (refundId) order.paymentDetails.refundId = refundId;
          if (totalRefundedPaise > 0) {
            order.paymentDetails.refundAmount = Math.round(totalRefundedPaise) / 100;
          } else if (refundAmountRs > 0) {
            order.paymentDetails.refundAmount = refundAmountRs;
          }
          order.paymentDetails.refundStatus = rawRefundStatus || 'processing';
          if (refundArn) order.paymentDetails.refundArn = refundArn;
          if (!order.paymentDetails.refundedAt) order.paymentDetails.refundedAt = new Date();

          if (!order.tracking) order.tracking = { statusHistory: [] };
          if (!Array.isArray(order.tracking.statusHistory)) order.tracking.statusHistory = [];

          const refundNote = `[Razorpay Webhook: ${event}] Refund of INR ${refundAmountRs.toLocaleString('en-IN')} (${refundId || 'N/A'}). Status: ${targetPaymentStatus}.`;
          if (!order.paymentNotes || !order.paymentNotes.includes(refundNote)) {
            order.paymentNotes = order.paymentNotes ? `${order.paymentNotes}\n${refundNote}` : refundNote;
          }

          let shouldRestore = false;
          // Only cancel full order & restore all items when refund covers the full order total
          if (isFullRefund && ['order_received', 'pending', 'yet_to_move', 'confirmed'].includes(order.status) && !order.stockRestored) {
            order.status = 'cancelled';
            order.stockRestored = true;
            shouldRestore = true;
          }

          await order.save();
          if (shouldRestore) {
            await restoreOrderItemsAtomically(order.items);
          }
        }
      }
    }

    if (event === 'refund.failed') {
      const paymentId = refundEntity?.payment_id || paymentEntity?.id;
      const razorpayOrderId = paymentEntity?.order_id;
      const refundId = refundEntity?.id || '';
      const failureReason = refundEntity?.error_description || 'Refund failed on banking network';

      if (paymentId || razorpayOrderId) {
        const order = await Order.findOne({
          $or: [
            ...(paymentId ? [{ 'paymentDetails.razorpayPaymentId': paymentId }] : []),
            ...(razorpayOrderId ? [{ 'paymentDetails.razorpayOrderId': razorpayOrderId }] : [])
          ]
        });
        if (order) {
          const failNote = `[Razorpay Webhook: refund.failed] Refund attempt (${refundId}) failed: ${failureReason}`;
          order.paymentNotes = order.paymentNotes ? `${order.paymentNotes}\n${failNote}` : failNote;
          await order.save();
        }
      }
    }

    if (event === 'payment.dispute.created' || event === 'payment.dispute.lost') {
      const paymentId = paymentEntity?.id || payload?.payload?.dispute?.entity?.payment_id;
      if (paymentId) {
        await Order.updateOne(
          { 'paymentDetails.razorpayPaymentId': paymentId },
          {
            $set: {
              paymentNotes: `[DISPUTE ALERT: ${event}] Review payment ${paymentId} in Razorpay dashboard.`
            }
          }
        );
      }
    }

    await WebhookEvent.updateOne(
      { provider: 'razorpay', eventId: String(eventId) },
      { $set: { status: 'processed', processedAt: new Date() } }
    );

    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Webhook error:', err.message);
    res.status(500).send('Webhook handler error');
  }
});

module.exports = router;
