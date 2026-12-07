const rateLimit = require('express-rate-limit');
const securityConfig = require('../config/securityConfig');
const { normalizePhone, normalizeEmail } = require('../utils/securityHelpers');

/**
 * Bounded in-memory store compatible with express-rate-limit v7 (zero Redis dependency).
 */
class MemoryRateLimitStore {
  constructor({ prefix = 'rl:', windowMs }) {
    this.prefix = prefix;
    this.windowMs = windowMs;
    this.hits = new Map();
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const [k, v] of this.hits.entries()) {
        if (v.resetTime <= now) this.hits.delete(k);
      }
    }, Math.max(30000, Math.min(windowMs, 300000)));
    if (this.timer.unref) this.timer.unref();
  }

  async increment(key) {
    const namespaced = `${this.prefix}${key}`;
    const now = Date.now();
    const existing = this.hits.get(namespaced);
    if (!existing || existing.resetTime <= now) {
      if (this.hits.size >= 50000) {
        // Purge expired buckets first; only evict oldest keys if still at cap (never wipe active counters globally)
        for (const [k, v] of this.hits.entries()) {
          if (v.resetTime <= now) this.hits.delete(k);
        }
        while (this.hits.size >= 50000) {
          const oldestKey = this.hits.keys().next().value;
          if (!oldestKey) break;
          this.hits.delete(oldestKey);
        }
      }
      const entry = { count: 1, resetTime: now + this.windowMs };
      this.hits.set(namespaced, entry);
      return { totalHits: 1, resetTime: new Date(entry.resetTime) };
    }
    existing.count += 1;
    // Refresh insertion order for LRU behavior
    this.hits.delete(namespaced);
    this.hits.set(namespaced, existing);
    return { totalHits: existing.count, resetTime: new Date(existing.resetTime) };
  }

  async decrement(key) {
    const existing = this.hits.get(`${this.prefix}${key}`);
    if (existing && existing.count > 0) existing.count -= 1;
  }

  async resetKey(key) {
    this.hits.delete(`${this.prefix}${key}`);
  }
}

const getTrustedIp = (req) => {
  // Rely on Express's req.ip which honors app.set('trust proxy', ...) safely
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
};

const getPhoneFromReq = (req) => {
  const raw = req.body?.phone || req.body?.customer?.phone || req.params?.phone || '';
  const norm = normalizePhone(raw);
  return norm.valid ? norm.phone10 : '';
};

const getEmailFromReq = (req) => {
  const raw = req.body?.email || req.body?.customer?.email || '';
  const norm = normalizeEmail(raw);
  return norm.valid ? norm.email : '';
};

/**
 * Factory for standard rate limiters with Retry-After headers and customizable key generators.
 */
const createLimiter = ({
  name,
  windowMs,
  max,
  message = 'Too many requests. Please slow down and try again later.',
  keyGenerator = (req) => getTrustedIp(req),
  failClosed = false,
  skip = null
}) => {
  return rateLimit({
    windowMs,
    max: () => (process.env.DISABLE_RATE_LIMITS === 'true' ? 100000 : max),
    standardHeaders: 'draft-7',
    legacyHeaders: true,
    store: new MemoryRateLimitStore({ prefix: `fc:${name}:`, windowMs }),
    keyGenerator,
    skip: skip || ((req) => req.method === 'OPTIONS'),
    handler: (req, res, _next, options) => {
      const retryAfterSec = Math.max(1, Math.ceil((options.windowMs || 60000) / 1000));
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds: retryAfterSec
      });
    }
  });
};

/**
 * In-flight concurrency guard per resource key to prevent simultaneous burst races.
 */
const activeConcurrencyMap = new Map();
const createConcurrencyLimiter = ({ name = 'op', maxConcurrent = 3, keyFn = (req) => getTrustedIp(req) }) => {
  return (req, res, next) => {
    const key = `${name}:${keyFn(req)}`;
    const current = activeConcurrencyMap.get(key) || 0;
    if (current >= maxConcurrent) {
      res.set('Retry-After', '5');
      return res.status(429).json({
        success: false,
        message: 'Too many simultaneous requests in progress. Please wait a moment.'
      });
    }
    activeConcurrencyMap.set(key, current + 1);
    let cleaned = false;
    const release = () => {
      if (cleaned) return;
      cleaned = true;
      const latest = activeConcurrencyMap.get(key) || 1;
      if (latest <= 1) activeConcurrencyMap.delete(key);
      else activeConcurrencyMap.set(key, latest - 1);
    };
    res.on('finish', release);
    res.on('close', release);
    return next();
  };
};

// Compound Key Builders (never trust unauthenticated client-supplied sessionId)
const ipPlusEmailKey = (req) => {
  const email = getEmailFromReq(req);
  return email ? `${getTrustedIp(req)}:e:${email}` : getTrustedIp(req);
};
const ipPlusUserKey = (req) => {
  const uid = req.user?._id ? String(req.user._id) : 'anon';
  return `${getTrustedIp(req)}:u:${uid}`;
};
const ipPlusPhoneKey = (req) => {
  const phone = getPhoneFromReq(req);
  return phone ? `${getTrustedIp(req)}:p:${phone}` : getTrustedIp(req);
};
const phoneOnlyKey = (req) => getPhoneFromReq(req) || getTrustedIp(req);
const emailDestinationKey = (req) => {
  const email = getEmailFromReq(req);
  return email ? `${getTrustedIp(req)}:e:${email}` : `ip:${getTrustedIp(req)}`;
};
const phoneDestinationKey = (req) => {
  const phone = getPhoneFromReq(req);
  return phone ? `${getTrustedIp(req)}:p:${phone}` : `ip:${getTrustedIp(req)}`;
};

// All Endpoint Rate Limit Policies (Phase 7)
const generalLimiter = createLimiter({
  name: 'general',
  windowMs: securityConfig.rateLimit.generalWindowMs,
  max: securityConfig.rateLimit.generalMax,
  message: 'Too many requests from this network. Please wait a few minutes.'
});

const registerLimiter = createLimiter({
  name: 'register',
  windowMs: 60 * 60 * 1000,
  max: 8,
  message: 'Too many account registration attempts. Please try again later.',
  failClosed: true
});

const loginLimiter = createLimiter({
  name: 'login',
  windowMs: 15 * 60 * 1000,
  max: 12,
  keyGenerator: ipPlusEmailKey,
  message: 'Too many sign-in attempts. Please wait 15 minutes before trying again.',
  failClosed: true
});

const loginIpLimiter = createLimiter({
  name: 'login_ip',
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many sign-in attempts from this network. Please wait 15 minutes before trying again.',
  failClosed: true
});

const otpSendLimiter = createLimiter({
  name: 'otp_send_dest',
  windowMs: securityConfig.otp.requestWindowMinutes * 60 * 1000,
  max: securityConfig.otp.maxRequestsPerWindow,
  keyGenerator: emailDestinationKey,
  message: 'Too many OTP requests for this email. Please wait before requesting another code.',
  failClosed: true
});

const otpPhoneSendLimiter = createLimiter({
  name: 'otp_send_phone',
  windowMs: securityConfig.otp.requestWindowMinutes * 60 * 1000,
  max: securityConfig.otp.maxRequestsPerWindow,
  keyGenerator: phoneDestinationKey,
  message: 'Too many COD OTP requests for this number. Please wait before requesting another code.',
  failClosed: true
});

const otpSendIpHourlyLimiter = createLimiter({
  name: 'otp_send_ip_hr',
  windowMs: 60 * 60 * 1000,
  max: securityConfig.otp.ipHourlyLimit,
  message: 'Hourly OTP request limit reached for this network. Please try again later.',
  failClosed: true
});

const otpSendIpDailyLimiter = createLimiter({
  name: 'otp_send_ip_day',
  windowMs: 24 * 60 * 60 * 1000,
  max: securityConfig.otp.ipDailyLimit,
  message: 'Daily OTP request limit reached for this network. Please try again tomorrow.',
  failClosed: true
});

const otpVerifyLimiter = createLimiter({
  name: 'otp_verify',
  windowMs: 15 * 60 * 1000,
  max: 12,
  keyGenerator: ipPlusEmailKey,
  message: 'Too many verification attempts. Please request a fresh code after waiting.',
  failClosed: true
});

const otpVerifyIpLimiter = createLimiter({
  name: 'otp_verify_ip',
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many verification attempts from this network. Please slow down and try again later.',
  failClosed: true
});

const forgotPasswordLimiter = createLimiter({
  name: 'forgot_pw',
  windowMs: 60 * 60 * 1000,
  max: 6,
  keyGenerator: ipPlusEmailKey,
  message: 'Too many password reset requests. Please try again in an hour.',
  failClosed: true
});

const passwordResetLimiter = createLimiter({
  name: 'reset_pw',
  windowMs: 15 * 60 * 1000,
  max: 8,
  keyGenerator: ipPlusEmailKey,
  message: 'Too many password reset verification attempts. Please wait 15 minutes.',
  failClosed: true
});

// Backwards-compatible aliases
const authLimiter = loginLimiter;
const otpLimiter = otpSendLimiter;

const productSearchLimiter = createLimiter({
  name: 'prod_search',
  windowMs: 60 * 1000,
  max: 45,
  message: 'Search rate limit reached. Please slow down.'
});

const productListLimiter = createLimiter({
  name: 'prod_list',
  windowMs: 60 * 1000,
  max: 90
});

const productDetailLimiter = createLimiter({
  name: 'prod_detail',
  windowMs: 60 * 1000,
  max: 120
});

const cartLimiter = createLimiter({
  name: 'cart',
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: ipPlusUserKey
});

const checkoutLimiter = createLimiter({
  name: 'checkout',
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: ipPlusUserKey,
  message: 'Too many checkout requests. Please wait a few minutes.',
  failClosed: true
});

const codOrderLimiter = createLimiter({
  name: 'cod_order',
  windowMs: 60 * 60 * 1000,
  max: 8,
  keyGenerator: phoneOnlyKey,
  message: 'Too many Cash on Delivery order attempts for this number. Please try online payment or wait.',
  failClosed: true
});

const codOrderIpLimiter = createLimiter({
  name: 'cod_order_ip',
  windowMs: 60 * 60 * 1000,
  max: 15,
  message: 'Too many COD order attempts from this network. Please use online payment or try again later.',
  failClosed: true
});

const paymentCreateLimiter = createLimiter({
  name: 'pay_create',
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: ipPlusPhoneKey,
  failClosed: true
});

const paymentVerifyLimiter = createLimiter({
  name: 'pay_verify',
  windowMs: 15 * 60 * 1000,
  max: 25,
  keyGenerator: ipPlusUserKey,
  failClosed: true
});

const couponLimiter = createLimiter({
  name: 'coupon',
  windowMs: 15 * 60 * 1000,
  max: 25,
  keyGenerator: ipPlusUserKey
});

const shippingLimiter = createLimiter({
  name: 'shipping',
  windowMs: 60 * 1000,
  max: 45
});

const orderTrackLimiter = createLimiter({
  name: 'order_track',
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: ipPlusPhoneKey,
  message: 'Too many order tracking requests. Please wait before trying again.'
});

const orderCancelLimiter = createLimiter({
  name: 'order_cancel',
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: ipPlusUserKey
});

const profileUpdateLimiter = createLimiter({
  name: 'profile_upd',
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: ipPlusUserKey
});

const adminLimiter = createLimiter({
  name: 'admin',
  windowMs: 15 * 60 * 1000,
  max: 250,
  keyGenerator: ipPlusUserKey
});

const uploadLimiter = createLimiter({
  name: 'upload',
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyGenerator: ipPlusUserKey
});

const pdfLimiter = createLimiter({
  name: 'pdf',
  windowMs: 15 * 60 * 1000,
  max: 25,
  keyGenerator: ipPlusUserKey,
  message: 'Too many invoice PDF requests. Please wait before downloading again.'
});

const contactLimiter = createLimiter({
  name: 'contact',
  windowMs: 60 * 60 * 1000,
  max: 6,
  keyGenerator: ipPlusEmailKey,
  message: 'You have sent multiple inquiries recently. Please wait before sending another.',
  failClosed: true
});

const webhookLimiter = createLimiter({
  name: 'webhook',
  windowMs: 60 * 1000,
  max: 120
});

const uploadStaticLimiter = createLimiter({
  name: 'upload_static',
  windowMs: 60 * 1000,
  max: 120,
  message: 'Too many media asset requests. Please wait a moment.'
});

module.exports = {
  generalLimiter,
  authLimiter,
  otpLimiter,
  registerLimiter,
  loginLimiter,
  loginIpLimiter,
  otpSendLimiter,
  otpPhoneSendLimiter,
  otpSendIpHourlyLimiter,
  otpSendIpDailyLimiter,
  otpVerifyLimiter,
  otpVerifyIpLimiter,
  forgotPasswordLimiter,
  passwordResetLimiter,
  productSearchLimiter,
  productListLimiter,
  productDetailLimiter,
  cartLimiter,
  checkoutLimiter,
  codOrderLimiter,
  codOrderIpLimiter,
  paymentCreateLimiter,
  paymentVerifyLimiter,
  couponLimiter,
  shippingLimiter,
  orderTrackLimiter,
  orderCancelLimiter,
  profileUpdateLimiter,
  adminLimiter,
  uploadLimiter,
  uploadStaticLimiter,
  pdfLimiter,
  contactLimiter,
  webhookLimiter,
  createConcurrencyLimiter,
  createLimiter
};
