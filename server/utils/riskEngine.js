const crypto = require('crypto');
const Order = require('../models/Order');
const RiskProfile = require('../models/RiskProfile');
const securityConfig = require('../config/securityConfig');
const { getSettingValue } = require('./settingsHelper');

const ACTIVE_ORDER_STATUSES = ['pending', 'yet_to_move', 'order_received', 'confirmed', 'shipped'];

/**
 * Computes a deterministic cart + shipping signature to detect identical rapid duplicate orders.
 */
const computeOrderFingerprint = ({ items = [], phone10 = '', pincode = '', street = '', paymentMethod = '' }) => {
  const normalizedItems = items
    .map((i) => ({
      p: String(i.product),
      s: String(i.size || '').trim().toLowerCase(),
      c: String(i.color || '').trim().toLowerCase(),
      q: Number(i.quantity)
    }))
    .sort((a, b) => `${a.p}:${a.s}:${a.c}`.localeCompare(`${b.p}:${b.s}:${b.c}`));

  const payload = JSON.stringify({
    items: normalizedItems,
    phone10,
    pincode,
    street: String(street || '').trim().toLowerCase().replace(/\s+/g, ' '),
    paymentMethod
  });

  return crypto.createHash('sha256').update(payload).digest('hex');
};

/**
 * Verifies a Cloudflare Turnstile token when Turnstile CAPTCHA is configured/required.
 */
const verifyTurnstileToken = async (token, remoteIp = '') => {
  if (!securityConfig.captcha.enabled || !securityConfig.captcha.secretKey) {
    return { ok: true, bypassed: true, reason: 'captcha_not_configured' };
  }
  if (!token || typeof token !== 'string') {
    return { ok: false, reason: 'CAPTCHA verification token is required.' };
  }
  try {
    const body = new URLSearchParams({
      secret: securityConfig.captcha.secretKey,
      response: token.trim(),
      ...(remoteIp ? { remoteip: remoteIp } : {})
    });
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(5000)
    });
    const data = await resp.json();
    if (!data?.success) {
      return { ok: false, reason: 'CAPTCHA challenge failed. Please try again.' };
    }
    return { ok: true };
  } catch (err) {
    console.warn('[RiskEngine] Turnstile verification error:', err.message);
    return { ok: false, reason: 'Unable to verify CAPTCHA right now. Please try again.' };
  }
};

/**
 * Loads dynamic COD & risk policy thresholds from env securityConfig + optional Admin Settings overrides.
 */
const getDynamicCheckoutPolicy = async () => {
  const [
    codEnabledSetting,
    codMaxAmountSetting,
    codMaxActiveSetting,
    codGuestOtpSetting,
    blockedPinsSetting
  ] = await Promise.all([
    getSettingValue('codEnabled', securityConfig.cod.enabled),
    getSettingValue('codMaxAmount', securityConfig.cod.maxAmountInr),
    getSettingValue('codMaxActiveOrders', securityConfig.cod.maxActiveOrdersPerCustomer),
    getSettingValue('codAlwaysRequireGuestOtp', securityConfig.cod.alwaysRequireGuestCodOtp),
    getSettingValue('codBlockedPincodes', securityConfig.cod.blockedPincodes)
  ]);

  return {
    codEnabled: codEnabledSetting !== false,
    codMaxAmount: Number(codMaxAmountSetting) > 0 ? Number(codMaxAmountSetting) : securityConfig.cod.maxAmountInr,
    codMaxActiveOrders: Number(codMaxActiveSetting) > 0 ? Number(codMaxActiveSetting) : securityConfig.cod.maxActiveOrdersPerCustomer,
    codAlwaysRequireGuestOtp: Boolean(codGuestOtpSetting),
    blockedPincodes: Array.isArray(blockedPinsSetting)
      ? blockedPinsSetting.map((p) => String(p).trim()).filter(Boolean)
      : securityConfig.cod.blockedPincodes
  };
};

/**
 * Evaluates guest checkout and COD abuse risk using multiple non-IP-only signals:
 * normalized phone, normalized address fingerprint, account standing, RTO/refusal history,
 * order velocity, order value, and active COD orders.
 */
const assessOrderRisk = async ({
  phone10,
  email,
  addressFingerprint,
  pincode,
  totalAmount,
  totalQuantity,
  paymentMethod = 'cod',
  user = null,
  codEligibleAllItems = true
}) => {
  const policy = await getDynamicCheckoutPolicy();
  const reasons = [];
  let score = 0;
  let blocked = false;
  let blockReason = '';
  let codAllowed = policy.codEnabled && codEligibleAllItems;
  let codBlockReason = !policy.codEnabled
    ? 'Cash on Delivery is currently disabled for checkout.'
    : !codEligibleAllItems
    ? 'One or more items in your bag are only eligible for online payment.'
    : '';

  const queries = [];
  if (phone10) queries.push({ identifierType: 'phone', identifierValue: phone10 });
  if (email) queries.push({ identifierType: 'email', identifierValue: email.toLowerCase() });
  if (addressFingerprint) queries.push({ identifierType: 'address', identifierValue: addressFingerprint });
  if (user?._id) queries.push({ identifierType: 'user', identifierValue: String(user._id) });

  const profiles = queries.length > 0 ? await RiskProfile.find({ $or: queries }).lean() : [];
  const now = new Date();

  // Check explicit RiskProfile flags / blocks / cooldowns / RTO history
  for (const profile of profiles) {
    if (profile.isBlocked) {
      blocked = true;
      blockReason = profile.flagReason || 'This account or delivery contact is temporarily restricted from placing orders.';
      score = 100;
      reasons.push(`blocked_${profile.identifierType}`);
    }
    if (profile.cooldownUntil && new Date(profile.cooldownUntil) > now) {
      blocked = true;
      blockReason = 'Too many failed or suspicious attempts recently. Please wait a few minutes before retrying.';
      score = Math.max(score, 90);
      reasons.push(`cooldown_${profile.identifierType}`);
    }
    if (profile.codDisabled && paymentMethod === 'cod') {
      codAllowed = false;
      codBlockReason = profile.flagReason || 'Cash on Delivery is disabled for this phone number or address. Please use online payment.';
      score += 35;
      reasons.push(`cod_disabled_${profile.identifierType}`);
    }
    if (profile.isFlagged) {
      score += 30;
      reasons.push(`flagged_${profile.identifierType}`);
    }
    const rtoAndRefusals = (profile.rtoCount || 0) + (profile.refusedDeliveryCount || 0);
    if (rtoAndRefusals >= securityConfig.cod.maxRtoOrRefusalCount) {
      score += 40;
      reasons.push(`high_rto_refusal_${profile.identifierType}`);
      if (paymentMethod === 'cod') {
        codAllowed = false;
        codBlockReason = 'Cash on Delivery is unavailable due to previous undelivered or refused COD shipments. Please pay online.';
      }
    } else if (rtoAndRefusals > 0 || (profile.cancelledCount || 0) >= 3) {
      score += 20;
      reasons.push(`cancellations_${profile.identifierType}`);
    }
    if ((profile.failedAttemptsCount || 0) >= 3) {
      score += 15;
      reasons.push(`recent_failures_${profile.identifierType}`);
    }
    if (typeof profile.riskScoreOverride === 'number') {
      score = Math.max(score, profile.riskScoreOverride);
    }
  }

  // Blocked pincode for COD
  if (paymentMethod === 'cod' && pincode && policy.blockedPincodes.includes(pincode)) {
    codAllowed = false;
    codBlockReason = 'Cash on Delivery is not serviceable at this PIN code. Please complete payment online.';
    reasons.push('cod_blocked_pincode');
  }

  // COD value limit check
  if (paymentMethod === 'cod' && totalAmount > policy.codMaxAmount) {
    codAllowed = false;
    codBlockReason = `Cash on Delivery is available for orders up to INR ${policy.codMaxAmount.toLocaleString('en-IN')}. Please pay online for higher value orders.`;
    reasons.push('cod_over_limit');
  }

  // Multi-signal velocity checks (phone + address across recent window)
  const phoneWindowStart = new Date(Date.now() - securityConfig.cod.phoneWindowHours * 60 * 60 * 1000);
  const [activeCodCount, phoneWindowCodCount, addressWindowOrderCount] = await Promise.all([
    Order.countDocuments({
      $or: [
        ...(phone10 ? [{ 'customer.phone': phone10 }] : []),
        ...(email ? [{ 'customer.email': email.toLowerCase() }] : []),
        ...(user?._id ? [{ user: user._id }] : [])
      ],
      paymentMethod: 'cod',
      status: { $in: ACTIVE_ORDER_STATUSES },
      paymentStatus: { $ne: 'paid' }
    }),
    phone10
      ? Order.countDocuments({
          'customer.phone': phone10,
          paymentMethod: 'cod',
          createdAt: { $gte: phoneWindowStart },
          status: { $ne: 'cancelled' }
        })
      : Promise.resolve(0),
    addressFingerprint
      ? Order.countDocuments({
          'securityAudit.addressFingerprint': addressFingerprint,
          createdAt: { $gte: phoneWindowStart },
          status: { $ne: 'cancelled' }
        })
      : Promise.resolve(0)
  ]);

  if (paymentMethod === 'cod' && activeCodCount >= policy.codMaxActiveOrders) {
    codAllowed = false;
    codBlockReason = `You already have ${activeCodCount} active Cash on Delivery orders awaiting delivery. Please use online payment for additional orders.`;
    score += 25;
    reasons.push('active_cod_limit');
  }

  if (paymentMethod === 'cod' && phoneWindowCodCount >= securityConfig.cod.maxCodOrdersPerPhoneWindow) {
    codAllowed = false;
    codBlockReason = 'Too many Cash on Delivery orders placed from this mobile number in the last 24 hours. Please use online payment.';
    score += 30;
    reasons.push('phone_cod_velocity');
  }

  if (addressWindowOrderCount >= 4) {
    score += 25;
    reasons.push('address_velocity');
  }

  // Guest / High value / Bulk quantity risk scoring
  if (!user) {
    score += 10;
    reasons.push('guest_checkout');
  } else if (!user.isVerified) {
    score += 10;
    reasons.push('unverified_account');
  }

  if (totalAmount >= securityConfig.checkout.highValueThresholdInr) {
    score += 20;
    reasons.push('high_order_value');
  }

  if (totalQuantity >= Math.max(5, Math.floor(securityConfig.checkout.maxTotalQtyPerOrder / 2))) {
    score += 15;
    reasons.push('high_quantity');
  }

  score = Math.min(100, Math.max(0, score));

  if (score >= securityConfig.cod.blockRiskScore && paymentMethod === 'cod') {
    codAllowed = false;
    codBlockReason = codBlockReason || 'This order requires online payment due to automated risk verification.';
  }

  const requiresCaptcha =
    securityConfig.captcha.enabled && score >= securityConfig.captcha.requireOnRiskScore;

  const requiresCodOtp =
    paymentMethod === 'cod' &&
    codAllowed &&
    ((!user && policy.codAlwaysRequireGuestOtp) || score >= securityConfig.cod.requireOtpOnRiskScore);

  const requiresManualReview =
    paymentMethod === 'cod' &&
    codAllowed &&
    score >= securityConfig.cod.manualReviewRiskScore;

  return {
    score,
    reasons,
    blocked,
    blockReason,
    codAllowed,
    codBlockReason,
    requiresCaptcha,
    requiresCodOtp,
    requiresManualReview,
    policy,
    activeCodCount
  };
};

/**
 * Updates risk profiles incrementally when orders are placed, cancelled, RTO'd, refused, or fail verification.
 */
const recordRiskOutcome = async ({ phone10, email, addressFingerprint, userId, outcome }) => {
  const targets = [];
  if (phone10) targets.push({ identifierType: 'phone', identifierValue: phone10 });
  if (email) targets.push({ identifierType: 'email', identifierValue: email.toLowerCase() });
  if (addressFingerprint) targets.push({ identifierType: 'address', identifierValue: addressFingerprint });
  if (userId) targets.push({ identifierType: 'user', identifierValue: String(userId) });

  if (targets.length === 0) return;

  const inc = {};
  const set = {};
  if (outcome === 'cod_placed') {
    inc.codOrderCount = 1;
    set.lastOrderAt = new Date();
  } else if (outcome === 'cancelled') {
    inc.cancelledCount = 1;
  } else if (outcome === 'rto') {
    inc.rtoCount = 1;
  } else if (outcome === 'refused') {
    inc.refusedDeliveryCount = 1;
  } else if (outcome === 'failed_attempt') {
    inc.failedAttemptsCount = 1;
    set.lastFailedAt = new Date();
  }

  try {
    await Promise.all(
      targets.map((t) =>
        RiskProfile.findOneAndUpdate(
          t,
          {
            $setOnInsert: t,
            ...(Object.keys(inc).length > 0 ? { $inc: inc } : {}),
            ...(Object.keys(set).length > 0 ? { $set: set } : {})
          },
          { upsert: true, new: true }
        )
      )
    );
  } catch (err) {
    console.warn('[RiskEngine] Failed to update risk profile:', err.message);
  }
};

module.exports = {
  ACTIVE_ORDER_STATUSES,
  computeOrderFingerprint,
  verifyTurnstileToken,
  getDynamicCheckoutPolicy,
  assessOrderRisk,
  recordRiskOutcome
};
