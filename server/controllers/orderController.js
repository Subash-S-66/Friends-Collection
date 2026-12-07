const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Product = require('../models/Product');
const RiskProfile = require('../models/RiskProfile');
const VerificationToken = require('../models/VerificationToken');
const User = require('../models/User');
const securityConfig = require('../config/securityConfig');
const {
  deductOrderStockAtomically,
  rollbackStockDeduction,
  restoreOrderItemsAtomically,
  findMatchingVariant
} = require('../utils/inventoryManager');
const {
  buildVerifiedOrderPricing,
  validateCustomerPayload
} = require('../utils/orderPricing');
const {
  assessOrderRisk,
  computeOrderFingerprint,
  recordRiskOutcome,
  verifyTurnstileToken
} = require('../utils/riskEngine');
const {
  normalizePhone,
  normalizeEmail,
  hashOtp,
  verifyOtpHash,
  escapeRegex,
  parsePagination,
  sanitizeHttpUrl,
  maskPhone,
  maskEmail,
  isTrustedClientOrigin
} = require('../utils/securityHelpers');
const { logAudit } = require('../utils/auditLogger');
const { sendVerificationTokenEmail } = require('../utils/emailService');

function getCourierTrackingUrl(courier, trackingNumber) {
  if (!trackingNumber) return '';
  const num = encodeURIComponent(trackingNumber.trim());
  const c = (courier || '').toLowerCase();
  if (c.includes('delhivery')) return `https://www.delhivery.com/track/package/${num}`;
  if (c.includes('dtdc')) return `https://www.dtdc.in/tracking/shipment-tracking.asp?trCode=${num}`;
  if (c.includes('blue dart') || c.includes('bluedart')) return `https://www.bluedart.com/tracking?trackFor=0&trackNo=${num}`;
  if (c.includes('speed post') || c.includes('india post')) return 'https://www.indiapost.gov.in/_layouts/15/dop.portal.tracking/trackconsignment.aspx';
  if (c.includes('professional')) return 'https://www.tpcindia.com/track.aspx';
  if (c.includes('st courier')) return `https://stcourier.com/track/shipment/${num}`;
  return '';
}

/**
 * Helper to get live database available stock for product or variant.
 */
async function getEffectiveAvailableStock(productId, size = '', color = '') {
  if (!productId || !mongoose.isValidObjectId(productId)) return 0;
  const product = await Product.findById(productId);
  if (!product || product.isActive === false) return 0;

  if (Array.isArray(product.variants) && product.variants.length > 0) {
    const v = findMatchingVariant(product.variants, size, color);
    if (!v) return 0;
    return Math.max(0, Math.min(Number(product.stock) || 0, Number(v.stock) || 0));
  }

  return Math.max(0, Number(product.stock) || 0);
}

/**
 * Syncs customer delivery address cleanly to authenticated user's profile when saveAddress is checked.
 */
async function syncCustomerAddressToProfile(userId, customer) {
  try {
    const user = await User.findById(userId);
    if (!user) return;
    if (!user.phone && customer.phone) user.phone = customer.phone;
    if (customer.secondaryPhone) user.secondaryPhone = customer.secondaryPhone;
    if (customer.gstNumber) user.gstNumber = customer.gstNumber;

    const cleanStreet = customer.address.street.trim();
    const cleanPincode = customer.address.pincode.trim();
    const cleanCity = customer.address.city.trim();
    const cleanState = customer.address.state.trim();

    const existingIdx = user.savedAddresses.findIndex(
      (a) => a.street?.toLowerCase() === cleanStreet.toLowerCase() && a.pincode === cleanPincode
    );

    if (existingIdx >= 0) {
      user.savedAddresses[existingIdx].city = cleanCity;
      user.savedAddresses[existingIdx].state = cleanState;
      user.savedAddresses[existingIdx].phone = customer.phone;
      user.savedAddresses[existingIdx].secondaryPhone = customer.secondaryPhone || '';
      user.savedAddresses[existingIdx].gstNumber = customer.gstNumber || '';
    } else {
      user.savedAddresses.push({
        label: 'Home',
        street: cleanStreet,
        city: cleanCity,
        state: cleanState,
        pincode: cleanPincode,
        phone: customer.phone,
        secondaryPhone: customer.secondaryPhone || '',
        gstNumber: customer.gstNumber || '',
        isDefault: user.savedAddresses.length === 0
      });
    }
    await user.save();
  } catch (err) {
    console.warn('Could not sync profile address:', err.message);
  }
}

// Reservation endpoints kept as safe backward-compatible handlers
exports.reserveCheckoutStock = async (req, res, next) => {
  try {
    res.json({ success: true, message: 'Checkout started' });
  } catch (error) {
    next(error);
  }
};

exports.releaseCheckoutStock = async (req, res, next) => {
  try {
    res.json({ success: true, message: 'Hold check completed' });
  } catch (error) {
    next(error);
  }
};

exports.getReservationStatus = async (req, res, next) => {
  try {
    res.json({ active: false, remainingSeconds: 0 });
  } catch (error) {
    next(error);
  }
};

// @desc    Send COD Verification OTP for risk-challenged guest/COD orders
// @route   POST /api/orders/cod-otp
exports.requestCodVerificationOtp = async (req, res, next) => {
  try {
    const phoneNorm = normalizePhone(req.body?.phone);
    if (!phoneNorm.valid) {
      return res.status(400).json({ message: phoneNorm.error });
    }
    const emailNorm = normalizeEmail(req.body?.email);
    if (!emailNorm.valid) {
      return res.status(400).json({ message: emailNorm.error });
    }

    const challengeKey = `cod:${phoneNorm.phone10}`;
    const cooldownMs = securityConfig.otp.resendCooldownSeconds * 1000;
    const recent = await VerificationToken.findOne({
      email: challengeKey,
      type: 'cod-verify',
      used: false,
      expiresAt: { $gt: new Date() }
    }).sort({ createdAt: -1 });

    if (recent && recent.lastSentAt) {
      const elapsed = Date.now() - new Date(recent.lastSentAt).getTime();
      if (elapsed < cooldownMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          message: `Please wait ${retryAfterSeconds} seconds before requesting another COD verification code.`,
          retryAfterSeconds
        });
      }
    }

    const rawOtp = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + securityConfig.otp.ttlMinutes * 60 * 1000);

    await VerificationToken.deleteMany({ email: challengeKey, type: 'cod-verify' });
    await VerificationToken.create({
      email: challengeKey,
      token: hashOtp(rawOtp, 'cod-verify'),
      type: 'cod-verify',
      maxAttempts: securityConfig.otp.maxVerifyAttempts,
      lastSentAt: new Date(),
      metadata: {
        phone: phoneNorm.phone10,
        email: emailNorm.email
      },
      expiresAt
    });

    await sendVerificationTokenEmail({
      to: emailNorm.email,
      token: rawOtp,
      name: String(req.body?.name || 'Customer').trim().slice(0, 60)
    });

    return res.json({
      success: true,
      message: `A 6-digit COD email verification code has been sent to ${emailNorm.email}.`
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Place new Cash on Delivery order (Hardened with risk scoring, idempotency, OTP & duplicate protection)
// @route   POST /api/orders
exports.placeOrder = async (req, res, next) => {
  let deductionResult = null;
  try {
    const { items, customer: rawCustomer, sessionId, captchaToken, codOtp } = req.body;
    const rawIdempotencyKey = (req.body.idempotencyKey || req.headers['x-idempotency-key'] || '').toString().trim();

    // 0. Guard untrusted cross-origin browser requests when Origin/Referer header is supplied
    const originHeader = req.headers.origin || req.headers.referer || '';
    if (originHeader && !isTrustedClientOrigin(originHeader)) {
      await logAudit({ req, action: 'ORDER_BLOCKED_ORIGIN', targetType: 'order', status: 'blocked' });
      return res.status(403).json({
        message: 'Order creation rejected: unauthorized request source.'
      });
    }

    // 1. Strict COD payment method check
    const requestedPaymentMethod = (req.body.paymentMethod || 'cod').toString().toLowerCase().trim();
    if (requestedPaymentMethod !== 'cod') {
      return res.status(400).json({
        message: 'Online payments must be processed via the secure Razorpay payment gateway.'
      });
    }

    // 2. Idempotency key deduplication (prevents double clicks or retry races)
    if (rawIdempotencyKey) {
      if (rawIdempotencyKey.length < 8 || rawIdempotencyKey.length > 128) {
        return res.status(400).json({ message: 'Invalid idempotency key format.' });
      }
      const existingByKey = await Order.findOne({ idempotencyKey: rawIdempotencyKey }).lean();
      if (existingByKey) {
        const cleanExisting = { ...existingByKey };
        delete cleanExisting.securityAudit;
        return res.status(200).json(cleanExisting);
      }
    }

    // 3. Validate & normalize customer mobile, email, PIN code, and delivery address
    const custValidation = validateCustomerPayload(rawCustomer);
    if (!custValidation.ok) {
      return res.status(custValidation.status).json({ message: custValidation.message });
    }
    const { customer, phoneInfo, addressInfo } = custValidation;

    if (req.user && req.user.isVerified === false && req.user.role !== 'admin') {
      return res.status(403).json({
        message: 'Please verify your email address before placing orders.'
      });
    }

    // 4. Authoritative server-side pricing, active product, COD item eligibility, qty & stock checks
    const pricing = await buildVerifiedOrderPricing({
      items,
      sessionId,
      getEffectiveAvailableStock,
      requireCodEligible: true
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
      gstRate: effectiveOrderGstRate,
      gstAmount: totalGstAmount,
      totalQuantity,
      codEligibleAllItems
    } = pricing;

    // 5. Duplicate identical order check within configurable window
    const orderFingerprint = computeOrderFingerprint({
      items: orderItems,
      phone10: phoneInfo.phone10,
      pincode: addressInfo.pincode,
      street: customer.address.street,
      paymentMethod: 'cod'
    });
    const dupWindowStart = new Date(Date.now() - securityConfig.checkout.duplicateOrderWindowMinutes * 60 * 1000);
    const recentIdenticalOrder = await Order.findOne({
      'securityAudit.orderFingerprint': orderFingerprint,
      createdAt: { $gte: dupWindowStart },
      status: { $ne: 'cancelled' }
    }).lean();

    if (recentIdenticalOrder) {
      return res.status(409).json({
        duplicatePrevented: true,
        orderId: recentIdenticalOrder.orderId,
        message: `An identical order (${recentIdenticalOrder.orderId}) was already placed moments ago. Please check your Order Tracking page instead of submitting twice.`
      });
    }

    // 6. Multi-signal Guest Checkout & COD Risk Assessment
    const risk = await assessOrderRisk({
      phone10: phoneInfo.phone10,
      email: customer.email,
      addressFingerprint: addressInfo.fingerprint,
      pincode: addressInfo.pincode,
      totalAmount,
      totalQuantity,
      paymentMethod: 'cod',
      user: req.user,
      codEligibleAllItems
    });

    if (risk.blocked) {
      await recordRiskOutcome({
        phone10: phoneInfo.phone10,
        email: customer.email,
        addressFingerprint: addressInfo.fingerprint,
        userId: req.user?._id,
        outcome: 'failed_attempt'
      });
      await logAudit({
        req,
        action: 'COD_ORDER_BLOCKED_RISK',
        targetType: 'order',
        status: 'blocked',
        details: { phone: maskPhone(phoneInfo.phone10), score: risk.score, reasons: risk.reasons }
      });
      return res.status(403).json({ message: risk.blockReason });
    }

    if (!risk.codAllowed) {
      await logAudit({
        req,
        action: 'COD_REJECTED_POLICY',
        targetType: 'order',
        status: 'blocked',
        details: { phone: maskPhone(phoneInfo.phone10), score: risk.score, reasons: risk.reasons }
      });
      return res.status(400).json({
        codRejected: true,
        message: risk.codBlockReason
      });
    }

    // 7. Conditional Cloudflare Turnstile CAPTCHA check on suspicious/high-risk attempts
    if (risk.requiresCaptcha) {
      const captchaCheck = await verifyTurnstileToken(captchaToken, req.ip);
      if (!captchaCheck.ok) {
        return res.status(403).json({
          requiresCaptcha: true,
          siteKey: securityConfig.captcha.siteKey,
          message: captchaCheck.reason || 'Please complete the security CAPTCHA check before placing this order.'
        });
      }
    }

    // 8. Conditional COD OTP Verification when risk score warrants it or guest OTP setting is enabled
    let codOtpVerified = false;
    if (risk.requiresCodOtp) {
      if (!codOtp) {
        return res.status(403).json({
          requiresCodOtp: true,
          message: 'Please verify your 6-digit COD confirmation code to place this Cash on Delivery order.'
        });
      }
      const challengeKey = `cod:${phoneInfo.phone10}`;
      const now = new Date();
      const otpRecord = await VerificationToken.findOne({
        email: challengeKey,
        type: 'cod-verify',
        used: false,
        expiresAt: { $gt: now }
      }).sort({ createdAt: -1 }).lean();

      if (!otpRecord) {
        return res.status(400).json({
          requiresCodOtp: true,
          message: 'COD verification code expired or not found. Please request a fresh code.'
        });
      }
      const maxAtt = otpRecord.maxAttempts || securityConfig.otp.maxVerifyAttempts;
      // Atomically claim one verification attempt slot before comparing HMAC hash
      const claimedOtp = await VerificationToken.findOneAndUpdate(
        {
          _id: otpRecord._id,
          used: false,
          expiresAt: { $gt: now },
          attempts: { $lt: maxAtt }
        },
        { $inc: { attempts: 1 } },
        { new: true }
      );
      if (!claimedOtp) {
        await VerificationToken.updateOne({ _id: otpRecord._id, attempts: { $gte: maxAtt } }, { $set: { used: true } });
        return res.status(400).json({
          requiresCodOtp: true,
          message: 'Too many invalid COD OTP attempts or code already used. Please request a new code.'
        });
      }
      if (!verifyOtpHash(codOtp, claimedOtp.token, 'cod-verify')) {
        if (claimedOtp.attempts >= maxAtt) {
          await VerificationToken.updateOne({ _id: claimedOtp._id }, { $set: { used: true } });
        }
        await recordRiskOutcome({
          phone10: phoneInfo.phone10,
          email: customer.email,
          addressFingerprint: addressInfo.fingerprint,
          outcome: 'failed_attempt'
        });
        return res.status(400).json({
          requiresCodOtp: true,
          message: claimedOtp.attempts >= maxAtt
            ? 'Too many invalid COD OTP attempts. Please request a new code.'
            : `Invalid COD verification code. ${Math.max(0, maxAtt - claimedOtp.attempts)} attempt(s) remaining.`
        });
      }
      const consumedOtp = await VerificationToken.findOneAndUpdate(
        { _id: claimedOtp._id, used: false },
        { $set: { used: true } },
        { new: true }
      );
      if (!consumedOtp) {
        return res.status(400).json({
          requiresCodOtp: true,
          message: 'COD verification code was already used. Please request a new code.'
        });
      }
      codOtpVerified = true;
    }

    // 9. Atomically deduct inventory (OCC)
    deductionResult = await deductOrderStockAtomically(orderItems);
    if (!deductionResult.success) {
      return res.status(409).json({
        message: deductionResult.error,
        isOutOfStock: true,
        failedItem: deductionResult.failedItem
      });
    }

    let orderUserId = req.user ? req.user._id : null;
    if (!orderUserId) {
      // Link only by verified account email (never by unverified phone number)
      const matchUser = await User.findOne({
        email: customer.email,
        isVerified: true
      }).select('_id').lean();
      if (matchUser) orderUserId = matchUser._id;
    }

    let order;
    try {
      order = await Order.create({
        items: orderItems,
        customer,
        user: orderUserId,
        totalAmount,
        shippingCharge,
        gstRate: effectiveOrderGstRate,
        gstAmount: totalGstAmount,
        status: 'order_received',
        paymentStatus: 'payment_pending', // Never mark COD paid before collection
        paymentMethod: 'cod',
        paymentNotes: (req.body.paymentNotes || '').toString().slice(0, 500),
        ...(rawIdempotencyKey ? { idempotencyKey: rawIdempotencyKey } : {}),
        codVerification: {
          otpVerified: codOtpVerified,
          manualReviewRequired: risk.requiresManualReview,
          codConfirmed: !risk.requiresManualReview,
          deliveryOutcome: 'none'
        },
        tracking: {
          statusHistory: [{
            status: 'order_received',
            message: risk.requiresManualReview
              ? 'Order placed (Cash on Delivery) — pending boutique phone confirmation.'
              : 'Order placed successfully (Cash on Delivery).',
            location: 'Boutique Showroom',
            timestamp: new Date()
          }]
        },
        securityAudit: {
          ipAddress: String(req.ip || req.socket?.remoteAddress || '').slice(0, 64),
          userAgent: String(req.headers['user-agent'] || '').slice(0, 250),
          riskScore: risk.score,
          riskReasons: risk.reasons,
          addressFingerprint: addressInfo.fingerprint,
          orderFingerprint
        }
      });
    } catch (createErr) {
      await rollbackStockDeduction(deductionResult.deductedItems).catch(() => {});
      // Handle rare concurrent race on identical idempotencyKey cleanly
      if (createErr.code === 11000 && rawIdempotencyKey) {
        const dup = await Order.findOne({ idempotencyKey: rawIdempotencyKey }).lean();
        if (dup) {
          delete dup.securityAudit;
          return res.status(200).json(dup);
        }
      }
      throw createErr;
    }

    await recordRiskOutcome({
      phone10: phoneInfo.phone10,
      email: customer.email,
      addressFingerprint: addressInfo.fingerprint,
      userId: orderUserId,
      outcome: 'cod_placed'
    });

    if (req.user && req.body.saveAddress) {
      await syncCustomerAddressToProfile(req.user._id, customer);
    }

    // Immediately wipe user's cart
    const cartUserId = order.user || (req.user ? req.user._id : null);
    if (cartUserId) {
      await User.findByIdAndUpdate(cartUserId, { $set: { cart: [] } }).catch(() => {});
    }
    if (req.user?._id && req.user._id.toString() !== cartUserId?.toString()) {
      await User.findByIdAndUpdate(req.user._id, { $set: { cart: [] } }).catch(() => {});
    }

    // Automatically dispatch Order Confirmation + Official Tax Invoice PDF email (non-blocking)
    try {
      const { sendOrderConfirmationEmail } = require('../utils/emailService');
      sendOrderConfirmationEmail({ order }).catch((mailErr) => {
        console.error(`⚠️ Order confirmation email failed for COD order #${order.orderId}:`, mailErr?.message || mailErr);
      });
    } catch (mailErr) {
      console.warn('Could not dispatch COD order confirmation email:', mailErr.message);
    }

    const orderResponse = order.toObject();
    delete orderResponse.securityAudit;
    res.status(201).json(orderResponse);
  } catch (error) {
    next(error);
  }
};

// @desc    Get user's orders
// @route   GET /api/orders/my
exports.getMyOrders = async (req, res, next) => {
  try {
    const cleanEmail = (req.user.email || '').toLowerCase().trim();

    // Authorize strictly by owning user._id or verified account email (prevents unverified phone IDOR)
    const orConditions = [{ user: req.user._id }];
    if (cleanEmail && req.user.isVerified !== false) {
      orConditions.push({ 'customer.email': cleanEmail });
    }

    const orders = await Order.find({ $or: orConditions })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const sanitized = orders.map((o) => {
      const copy = { ...o };
      delete copy.securityAudit;
      if (copy.paymentDetails) delete copy.paymentDetails.razorpaySignature;
      return copy;
    });

    res.json(sanitized);
  } catch (error) {
    next(error);
  }
};

// @desc    Track order by orderId or Razorpay Order ID (with PII protection)
// @route   GET /api/orders/track/:orderId
exports.trackOrder = async (req, res, next) => {
  try {
    const { phone } = req.query;
    const cleanOrderId = (req.params.orderId || '').trim();

    const lookupQuery = {
      $or: [
        { orderId: cleanOrderId },
        { orderId: cleanOrderId.toUpperCase() },
        { 'paymentDetails.razorpayOrderId': cleanOrderId }
      ]
    };

    if (mongoose.isValidObjectId(cleanOrderId)) {
      lookupQuery.$or.push({ _id: cleanOrderId });
    }

    const order = await Order.findOne(lookupQuery).lean();
    if (!order) {
      return res.status(404).json({ message: 'Order not found. Please verify your Order ID.' });
    }

    const isOwner = req.user && order.user && req.user._id.toString() === order.user.toString();
    const isAdmin = req.user && req.user.role === 'admin';
    let isPhoneMatched = false;

    if (phone) {
      const cleanInputPhone = String(phone).replace(/\D/g, '').slice(-10);
      const orderPhone = (order.customer?.phone || '').replace(/\D/g, '').slice(-10);
      const orderSecPhone = (order.customer?.secondaryPhone || '').replace(/\D/g, '').slice(-10);
      if (cleanInputPhone && cleanInputPhone.length === 10 && (cleanInputPhone === orderPhone || cleanInputPhone === orderSecPhone)) {
        isPhoneMatched = true;
      } else {
        return res.status(403).json({ message: 'Phone number does not match this order.' });
      }
    }

    const orderObj = { ...order };
    delete orderObj.securityAudit;
    if (orderObj.paymentDetails) {
      delete orderObj.paymentDetails.razorpaySignature;
    }

    const shouldMaskPii = !isOwner && !isAdmin && !isPhoneMatched;
    if (shouldMaskPii && orderObj.customer) {
      if (orderObj.customer.name) {
        const parts = orderObj.customer.name.trim().split(' ');
        orderObj.customer.name = `${parts[0].slice(0, 2)}***`;
      }
      if (orderObj.customer.address) {
        orderObj.customer.address.street = '**** (Hidden for Privacy)';
      }
      if (orderObj.customer.email) {
        orderObj.customer.email = maskEmail(orderObj.customer.email);
      }
      if (orderObj.customer.phone) {
        orderObj.customer.phone = maskPhone(orderObj.customer.phone);
      }
      if (orderObj.customer.secondaryPhone) {
        orderObj.customer.secondaryPhone = maskPhone(orderObj.customer.secondaryPhone);
      }
      delete orderObj.customer.gstNumber;
    }

    res.json(orderObj);
  } catch (error) {
    next(error);
  }
};

// @desc    Get authenticated user's orders associated with a phone number (prevents cross-customer scraping)
// @route   GET /api/orders/by-phone/:phone
exports.getOrdersByPhone = async (req, res, next) => {
  try {
    const rawPhone = (req.params.phone || req.query.phone || '').trim();
    const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);

    if (!cleanPhone || cleanPhone.length < 10) {
      return res.status(400).json({ message: 'Please enter a valid 10-digit mobile number' });
    }

    const phoneVariants = [
      cleanPhone,
      `+91${cleanPhone}`,
      `+91 ${cleanPhone}`,
      `91${cleanPhone}`,
      `0${cleanPhone}`
    ];

    const isAdmin = req.user && req.user.role === 'admin';
    const userEmail = (req.user?.email || '').toLowerCase().trim();
    const isVerifiedEmail = req.user?.isVerified !== false;

    const phoneFilter = {
      $or: [
        { 'customer.phone': { $in: phoneVariants } },
        { 'customer.secondaryPhone': { $in: phoneVariants } }
      ]
    };

    // Non-admins can only view orders tied strictly to their user account or verified account email
    const query = isAdmin
      ? phoneFilter
      : {
          $and: [
            phoneFilter,
            {
              $or: [
                { user: req.user._id },
                ...(userEmail && isVerifiedEmail ? [{ 'customer.email': userEmail }] : [])
              ]
            }
          ]
        };

    const orders = await Order.find(query).sort({ createdAt: -1 }).limit(50).lean();

    const sanitizedOrders = orders.map((o) => {
      const obj = { ...o };
      delete obj.securityAudit;
      if (obj.paymentDetails) {
        delete obj.paymentDetails.razorpaySignature;
      }
      return obj;
    });

    res.json(sanitizedOrders);
  } catch (error) {
    next(error);
  }
};

// @desc    Customer / Guest Order Cancellation (only early-stage unshipped orders with atomic stock restore)
// @route   POST /api/orders/:orderId/cancel
exports.cancelOrder = async (req, res, next) => {
  try {
    const cleanId = (req.params.orderId || '').trim();
    const reason = String(req.body?.reason || 'Cancelled by customer').trim().slice(0, 200);
    const bodyPhone = String(req.body?.phone || req.query?.phone || '').replace(/\D/g, '').slice(-10);

    const lookup = {
      $or: [
        { orderId: cleanId },
        { orderId: cleanId.toUpperCase() },
        ...(mongoose.isValidObjectId(cleanId) ? [{ _id: cleanId }] : [])
      ]
    };

    const order = await Order.findOne(lookup);
    if (!order) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    const isAdmin = req.user && req.user.role === 'admin';
    const isOwner =
      (req.user && order.user && req.user._id.toString() === order.user.toString()) ||
      (req.user?.isVerified !== false &&
        req.user?.email &&
        order.customer?.email &&
        req.user.email.toLowerCase() === order.customer.email.toLowerCase());
    const orderPhone = (order.customer?.phone || '').replace(/\D/g, '').slice(-10);
    const isPhoneVerified = Boolean(bodyPhone && bodyPhone.length === 10 && bodyPhone === orderPhone);

    if (!isAdmin && !isOwner && !isPhoneVerified) {
      return res.status(403).json({
        message: 'Authorization required: sign in with the purchasing account or verify your billing phone number.'
      });
    }

    if (order.status === 'cancelled') {
      return res.json({ success: true, message: 'Order is already cancelled.', order });
    }

    if (!['pending', 'yet_to_move', 'order_received', 'confirmed'].includes(order.status)) {
      return res.status(400).json({
        message: 'Orders that have already been shipped or delivered cannot be cancelled online. Please contact support.'
      });
    }

    const isPaidOnlineOrder = order.paymentMethod === 'razorpay' && order.paymentStatus === 'paid';
    const cancelSet = {
      status: 'cancelled',
      stockRestored: true
    };
    if (order.paymentMethod === 'cod') {
      cancelSet['codVerification.deliveryOutcome'] = 'cancelled';
    } else if (isPaidOnlineOrder) {
      const note = `[Customer Cancel] Prepaid order cancelled by customer (${reason}). Refund review required.`;
      cancelSet.paymentNotes = order.paymentNotes ? `${order.paymentNotes}\n${note}` : note;
    }

    // Atomic transition guard to prevent double stock restoration on concurrent requests
    const updatedOrder = await Order.findOneAndUpdate(
      { _id: order._id, status: { $ne: 'cancelled' }, stockRestored: { $ne: true } },
      {
        $set: cancelSet,
        $push: {
          'tracking.statusHistory': {
            status: 'cancelled',
            message: isPaidOnlineOrder
              ? `Order cancelled (${reason}). Paid amount will be reviewed for refund.`
              : `Order cancelled (${reason}).`,
            location: 'Boutique Showroom',
            timestamp: new Date()
          }
        }
      },
      { new: true }
    );

    if (!updatedOrder) {
      return res.status(409).json({ message: 'Order was already updated or cancelled.' });
    }

    await restoreOrderItemsAtomically(updatedOrder.items);
    await recordRiskOutcome({
      phone10: orderPhone,
      email: updatedOrder.customer?.email,
      addressFingerprint: updatedOrder.securityAudit?.addressFingerprint,
      userId: updatedOrder.user,
      outcome: 'cancelled'
    });
    await logAudit({
      req,
      action: 'CUSTOMER_CANCEL_ORDER',
      targetType: 'order',
      targetId: updatedOrder.orderId,
      details: { reason, isPaidOnlineOrder }
    });

    const respObj = updatedOrder.toObject();
    delete respObj.securityAudit;
    res.json({
      success: true,
      refundPending: isPaidOnlineOrder,
      message: isPaidOnlineOrder
        ? 'Order cancelled and inventory restored. Your prepaid payment is flagged for refund review.'
        : 'Order cancelled and inventory restored.',
      order: respObj
    });
  } catch (error) {
    next(error);
  }
};

// === ADMIN ===

// @desc    Get all orders (admin)
// @route   GET /api/orders/admin/all
exports.adminGetOrders = async (req, res, next) => {
  try {
    const { status, paymentStatus, search, startDate, endDate } = req.query;
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const query = {};

    if (status && status !== 'all') {
      if (status === 'pending' || status === 'yet_to_move' || status === 'order_received') {
        query.status = { $in: ['pending', 'yet_to_move', 'order_received'] };
      } else {
        query.status = status;
      }
    }

    if (paymentStatus && paymentStatus !== 'all') {
      if (paymentStatus === 'pending' || paymentStatus === 'payment_pending') {
        query.paymentStatus = { $in: ['pending', 'payment_pending'] };
      } else {
        query.paymentStatus = paymentStatus;
      }
    }

    if (search && typeof search === 'string' && search.trim()) {
      const escaped = escapeRegex(search.trim().slice(0, 80));
      query.$or = [
        { orderId: { $regex: escaped, $options: 'i' } },
        { 'paymentDetails.razorpayOrderId': { $regex: escaped, $options: 'i' } },
        { 'paymentDetails.razorpayPaymentId': { $regex: escaped, $options: 'i' } },
        { 'customer.phone': { $regex: escaped, $options: 'i' } },
        { 'customer.name': { $regex: escaped, $options: 'i' } }
      ];
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        const d1 = new Date(startDate);
        if (!isNaN(d1.getTime())) query.createdAt.$gte = d1;
      }
      if (endDate) {
        const d2 = new Date(`${endDate}T23:59:59.999Z`);
        if (!isNaN(d2.getTime())) query.createdAt.$lte = d2;
      }
      if (Object.keys(query.createdAt).length === 0) delete query.createdAt;
    }

    const total = await Order.countDocuments(query);
    const orders = await Order.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    res.json({ orders, page, pages: Math.ceil(total / limit), total });
  } catch (error) {
    next(error);
  }
};

// @desc    Get order details (admin)
// @route   GET /api/orders/admin/:id
exports.adminGetOrder = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid order ID' });
    }
    const order = await Order.findById(req.params.id).select('+securityAudit.riskScore +securityAudit.riskReasons').lean();
    if (!order) return res.status(404).json({ message: 'Order not found' });
    res.json(order);
  } catch (error) {
    next(error);
  }
};

// @desc    Update order status & shipping tracking (admin)
// @route   PUT /api/orders/admin/:id/status
exports.updateOrderStatus = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid order ID' });
    }
    const { status, paymentStatus, paymentNotes, notes, tracking, expectedDeliveryDate } = req.body;
    const ALLOWED_ORDER_STATUSES = new Set(['pending', 'yet_to_move', 'order_received', 'confirmed', 'shipped', 'delivered', 'cancelled']);
    const ALLOWED_PAYMENT_STATUSES = new Set(['pending', 'payment_pending', 'paid', 'failed', 'refund_processing', 'refunded']);

    if (status !== undefined && !ALLOWED_ORDER_STATUSES.has(status)) {
      return res.status(400).json({ message: `Invalid order status: ${status}` });
    }
    if (paymentStatus !== undefined && !ALLOWED_PAYMENT_STATUSES.has(paymentStatus)) {
      return res.status(400).json({ message: `Invalid payment status: ${paymentStatus}` });
    }

    const order = await Order.findById(req.params.id);

    if (!order) return res.status(404).json({ message: 'Order not found' });

    const prevStatus = order.status;
    // Re-deduct inventory atomically if an admin reactivates a previously cancelled/restored order
    if (prevStatus === 'cancelled' && status && status !== 'cancelled' && order.stockRestored) {
      const rededuction = await deductOrderStockAtomically(order.items);
      if (!rededuction.success) {
        return res.status(409).json({
          message: rededuction.error || 'Cannot reactivate order: insufficient current inventory.'
        });
      }
      order.stockRestored = false;
    }

    if (status) order.status = status;
    if (paymentStatus) {
      order.paymentStatus = paymentStatus;
      if (paymentStatus === 'paid' && !order.paidAt) {
        order.paidAt = new Date();
      }
    }
    if (paymentNotes !== undefined) order.paymentNotes = String(paymentNotes).slice(0, 1000);
    if (notes !== undefined) order.notes = String(notes).slice(0, 1000);

    if (expectedDeliveryDate !== undefined) {
      const trimmedDate = typeof expectedDeliveryDate === 'string' ? expectedDeliveryDate.trim().slice(0, 80) : '';
      order.expectedDeliveryDate = trimmedDate;
      if (!order.tracking) order.tracking = { statusHistory: [] };
      order.tracking.estimatedDelivery = trimmedDate;
    }

    if (tracking && typeof tracking === 'object') {
      if (!order.tracking) order.tracking = { statusHistory: [] };

      if (tracking.courier !== undefined) order.tracking.courier = String(tracking.courier).trim().slice(0, 80);
      if (tracking.trackingNumber !== undefined) order.tracking.trackingNumber = String(tracking.trackingNumber).trim().slice(0, 80);
      if (tracking.estimatedDelivery !== undefined) {
        const trimmedEst = typeof tracking.estimatedDelivery === 'string' ? tracking.estimatedDelivery.trim().slice(0, 80) : '';
        order.tracking.estimatedDelivery = trimmedEst;
        order.expectedDeliveryDate = trimmedEst;
      }
      if (tracking.notes !== undefined) order.tracking.notes = String(tracking.notes).trim().slice(0, 500);

      if (tracking.trackingUrl && String(tracking.trackingUrl).trim()) {
        const safeUrl = sanitizeHttpUrl(tracking.trackingUrl);
        if (!safeUrl) {
          return res.status(400).json({ message: 'Tracking URL must start with http:// or https://' });
        }
        order.tracking.trackingUrl = safeUrl;
      } else if (order.tracking.courier && order.tracking.trackingNumber) {
        const autoUrl = getCourierTrackingUrl(order.tracking.courier, order.tracking.trackingNumber);
        if (autoUrl) order.tracking.trackingUrl = autoUrl;
      }

      const historyMsg = tracking.message || (status !== prevStatus ? `Status updated to ${status}` : 'Tracking updated');
      if (!Array.isArray(order.tracking.statusHistory)) order.tracking.statusHistory = [];
      order.tracking.statusHistory.push({
        status: status || order.status,
        message: String(historyMsg).slice(0, 300),
        location: String(tracking.location || 'Boutique Showroom').slice(0, 120),
        timestamp: new Date()
      });
    }

    if (status && status !== prevStatus && !tracking) {
      if (!order.tracking) order.tracking = { statusHistory: [] };
      if (!Array.isArray(order.tracking.statusHistory)) order.tracking.statusHistory = [];
      const defaultMsgs = {
        order_received: 'Order placed & received at boutique.',
        confirmed: 'Order confirmed & packed with boutique care.',
        shipped: 'Order dispatched with courier partner.',
        delivered: 'Order delivered to doorstep.',
        cancelled: 'Order cancelled.'
      };
      const alreadyHasThisStatus = order.tracking.statusHistory.some((h) => h.status === status);
      if (!alreadyHasThisStatus) {
        order.tracking.statusHistory.push({
          status,
          message: defaultMsgs[status] || `Status updated to ${status.replace('_', ' ')}`,
          location: 'Boutique Showroom',
          timestamp: new Date()
        });
      }
    }

    // Atomic one-time stock restoration on cancellation
    let shouldRestoreStock = false;
    if (status === 'cancelled' && prevStatus !== 'cancelled' && !order.stockRestored) {
      order.stockRestored = true;
      shouldRestoreStock = true;
    }

    await order.save();

    if (shouldRestoreStock) {
      await restoreOrderItemsAtomically(order.items);
      await recordRiskOutcome({
        phone10: (order.customer?.phone || '').replace(/\D/g, '').slice(-10),
        email: order.customer?.email,
        addressFingerprint: order.securityAudit?.addressFingerprint,
        userId: order.user,
        outcome: 'cancelled'
      });
    }

    await logAudit({
      req,
      action: 'ADMIN_UPDATE_ORDER_STATUS',
      targetType: 'order',
      targetId: order.orderId,
      details: { prevStatus, newStatus: order.status, paymentStatus: order.paymentStatus }
    });

    if (status === 'confirmed' && prevStatus !== 'confirmed') {
      try {
        const { sendOrderConfirmationEmail } = require('../utils/emailService');
        sendOrderConfirmationEmail({ order }).catch((mailErr) =>
          console.error(`⚠️ Email dispatch failed when admin confirmed order #${order.orderId}:`, mailErr.message)
        );
      } catch (mailErr) {
        console.warn('Could not dispatch confirmation email:', mailErr.message);
      }
    }

    res.json(order);
  } catch (error) {
    next(error);
  }
};

// @desc    Admin COD confirmation, RTO/refusal logging, or per-customer COD block toggle
// @route   PUT /api/orders/admin/:id/cod-review
exports.adminReviewCodOrder = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid order ID' });
    }
    const { codConfirmed, deliveryOutcome, disableCodForCustomer, flagReason, adminNotes } = req.body;
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    if (order.soldOutAutoRefund && status && status !== 'cancelled') {
      return res.status(400).json({
        message: 'Cannot reactivate an order that failed due to concurrent sell-out and was auto-refunded.'
      });
    }

    if (!order.codVerification) order.codVerification = {};
    if (typeof codConfirmed === 'boolean') {
      order.codVerification.codConfirmed = codConfirmed;
      order.codVerification.manualReviewRequired = !codConfirmed;
      order.codVerification.codConfirmedAt = codConfirmed ? new Date() : null;
      order.codVerification.codConfirmedBy = req.user._id;
    }
    if (adminNotes !== undefined) {
      order.codVerification.adminNotes = String(adminNotes).slice(0, 500);
    }

    const cleanPhone = (order.customer?.phone || '').replace(/\D/g, '').slice(-10);
    const addrFp = order.securityAudit?.addressFingerprint || '';

    if (deliveryOutcome && ['none', 'delivered', 'rto', 'refused', 'cancelled'].includes(deliveryOutcome)) {
      const prevOutcome = order.codVerification.deliveryOutcome;
      order.codVerification.deliveryOutcome = deliveryOutcome;
      if ((deliveryOutcome === 'rto' || deliveryOutcome === 'refused') && prevOutcome !== deliveryOutcome) {
        await recordRiskOutcome({
          phone10: cleanPhone,
          email: order.customer?.email,
          addressFingerprint: addrFp,
          userId: order.user,
          outcome: deliveryOutcome
        });
      }
    }

    if (typeof disableCodForCustomer === 'boolean') {
      const targets = [
        ...(cleanPhone ? [{ identifierType: 'phone', identifierValue: cleanPhone }] : []),
        ...(addrFp ? [{ identifierType: 'address', identifierValue: addrFp }] : [])
      ];
      await Promise.all(
        targets.map((t) =>
          RiskProfile.findOneAndUpdate(
            t,
            {
              $setOnInsert: t,
              $set: {
                codDisabled: disableCodForCustomer,
                isFlagged: disableCodForCustomer,
                flagReason: String(flagReason || 'Moderated by admin on COD order review').slice(0, 200),
                updatedBy: req.user._id
              }
            },
            { upsert: true }
          )
        )
      );
    }

    await order.save();
    await logAudit({
      req,
      action: 'ADMIN_COD_REVIEW',
      targetType: 'order',
      targetId: order.orderId,
      details: { codConfirmed, deliveryOutcome, disableCodForCustomer }
    });

    res.json({ success: true, order });
  } catch (error) {
    next(error);
  }
};

// @desc    Get order stats (admin dashboard)
// @route   GET /api/orders/admin/stats
exports.getOrderStats = async (req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const weekAgo = new Date(today);
    weekAgo.setDate(weekAgo.getDate() - 7);

    const monthAgo = new Date(today);
    monthAgo.setMonth(monthAgo.getMonth() - 1);

    const [todayOrders, weekOrders, monthOrders, totalOrders, revenueResult, pendingOrders, statusCounts, paymentCounts] = await Promise.all([
      Order.countDocuments({ createdAt: { $gte: today } }),
      Order.countDocuments({ createdAt: { $gte: weekAgo } }),
      Order.countDocuments({ createdAt: { $gte: monthAgo } }),
      Order.countDocuments(),
      Order.aggregate([
        { $match: { status: { $ne: 'cancelled' } } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } }
      ]),
      Order.countDocuments({ status: { $in: ['pending', 'yet_to_move', 'order_received'] } }),
      Order.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ]),
      Order.aggregate([
        { $group: { _id: '$paymentStatus', count: { $sum: 1 } } }
      ])
    ]);

    const totalRevenue = revenueResult[0]?.total || 0;
    const statusMap = {};
    statusCounts.forEach((s) => { statusMap[s._id] = s.count; });
    const paymentMap = {};
    paymentCounts.forEach((p) => { paymentMap[p._id || 'pending'] = p.count; });

    res.json({
      todayOrders,
      weekOrders,
      monthOrders,
      totalOrders,
      totalRevenue,
      pendingOrders,
      statusBreakdown: statusMap,
      paymentBreakdown: paymentMap
    });
  } catch (error) {
    next(error);
  }
};

exports.getEffectiveAvailableStock = getEffectiveAvailableStock;
