/**
 * Centralized server-side security configuration.
 * All abuse, OTP, COD, rate-limit, and risk thresholds can be tuned via environment
 * variables (and select store-level overrides via admin Settings where appropriate)
 * without redeploying code edits.
 */

const parsePositiveInt = (val, fallback) => {
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const parseNonNegativeInt = (val, fallback) => {
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const parseBool = (val, fallback = false) => {
  if (val === undefined || val === null || val === '') return fallback;
  return String(val).toLowerCase() === 'true' || String(val) === '1';
};

const parseList = (val, fallback = []) => {
  if (!val || typeof val !== 'string') return fallback;
  return val.split(',').map((s) => s.trim()).filter(Boolean);
};

const securityConfig = {
  // Trust proxy configuration ('1' / 1 for single reverse proxy like Render/Cloudflare)
  trustProxy: (() => {
    const raw = process.env.TRUST_PROXY;
    if (raw === undefined || raw === '') return 1;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const num = Number(raw);
    return Number.isFinite(num) ? num : raw;
  })(),

  // OTP & Verification Limits
  otp: {
    ttlMinutes: parsePositiveInt(process.env.OTP_TTL_MINUTES, 5),
    resendCooldownSeconds: parsePositiveInt(process.env.OTP_RESEND_COOLDOWN_SECONDS, 60),
    maxVerifyAttempts: parsePositiveInt(process.env.OTP_MAX_ATTEMPTS, 5),
    maxRequestsPerWindow: parsePositiveInt(process.env.OTP_MAX_REQUESTS_PER_WINDOW, 3),
    requestWindowMinutes: parsePositiveInt(process.env.OTP_REQUEST_WINDOW_MINUTES, 15),
    ipHourlyLimit: parsePositiveInt(process.env.OTP_IP_HOURLY_LIMIT, 15),
    ipDailyLimit: parsePositiveInt(process.env.OTP_IP_DAILY_LIMIT, 40),
    hashSecret: (() => {
      const secret = process.env.OTP_HASH_SECRET || process.env.JWT_SECRET;
      if (!secret && process.env.NODE_ENV === 'production') {
        throw new Error('SECURITY FATAL: OTP_HASH_SECRET or JWT_SECRET must be configured in production.');
      }
      return secret || 'dev-otp-secret-local-only';
    })()
  },

  // Login & Account Lockout
  auth: {
    maxFailedLoginsPerAccount: parsePositiveInt(process.env.AUTH_MAX_FAILED_LOGINS, 5),
    accountLockMinutes: parsePositiveInt(process.env.AUTH_ACCOUNT_LOCK_MINUTES, 15),
    minPasswordLength: parsePositiveInt(process.env.AUTH_MIN_PASSWORD_LENGTH, 6),
    maxPasswordLength: parsePositiveInt(process.env.AUTH_MAX_PASSWORD_LENGTH, 128),
    jwtExpiry: process.env.JWT_EXPIRE || process.env.JWT_EXPIRY || '7d'
  },

  // Global Email Quota & Monitoring
  email: {
    dailyGlobalQuota: parsePositiveInt(process.env.EMAIL_DAILY_GLOBAL_QUOTA, 1500),
    perRecipientHourlyLimit: parsePositiveInt(process.env.EMAIL_PER_RECIPIENT_HOURLY_LIMIT, 25)
  },

  // Guest Checkout & COD Protection
  checkout: {
    maxQtyPerItem: parsePositiveInt(process.env.CHECKOUT_MAX_QTY_PER_ITEM, 10),
    maxTotalQtyPerOrder: parsePositiveInt(process.env.CHECKOUT_MAX_TOTAL_QTY, 25),
    duplicateOrderWindowMinutes: parsePositiveInt(process.env.CHECKOUT_DUPLICATE_WINDOW_MINUTES, 10),
    highValueThresholdInr: parsePositiveInt(process.env.CHECKOUT_HIGH_VALUE_INR, 15000),
    idempotencyTtlHours: parsePositiveInt(process.env.CHECKOUT_IDEMPOTENCY_TTL_HOURS, 24),
    allowedCountryCodes: parseList(process.env.ALLOWED_PHONE_COUNTRY_CODES, ['91', '+91'])
  },

  cod: {
    enabled: parseBool(process.env.COD_ENABLED, true),
    maxAmountInr: parsePositiveInt(process.env.COD_MAX_AMOUNT_INR, 10000),
    maxActiveOrdersPerCustomer: parsePositiveInt(process.env.COD_MAX_ACTIVE_ORDERS, 3),
    maxCodOrdersPerPhoneWindow: parsePositiveInt(process.env.COD_MAX_ORDERS_PER_PHONE_24H, 3),
    phoneWindowHours: parsePositiveInt(process.env.COD_PHONE_WINDOW_HOURS, 24),
    requireOtpOnRiskScore: parseNonNegativeInt(process.env.COD_REQUIRE_OTP_RISK_SCORE, 35),
    alwaysRequireGuestCodOtp: parseBool(process.env.COD_ALWAYS_REQUIRE_GUEST_OTP, false),
    manualReviewRiskScore: parseNonNegativeInt(process.env.COD_MANUAL_REVIEW_RISK_SCORE, 55),
    blockRiskScore: parseNonNegativeInt(process.env.COD_BLOCK_RISK_SCORE, 85),
    maxRtoOrRefusalCount: parsePositiveInt(process.env.COD_MAX_RTO_REFUSALS, 2),
    blockedPincodes: parseList(process.env.COD_BLOCKED_PINCODES, [])
  },

  // Bot / CAPTCHA (Cloudflare Turnstile)
  captcha: {
    enabled: parseBool(process.env.TURNSTILE_ENABLED, Boolean(process.env.TURNSTILE_SECRET_KEY)),
    secretKey: process.env.TURNSTILE_SECRET_KEY || '',
    siteKey: process.env.TURNSTILE_SITE_KEY || '',
    requireOnRiskScore: parseNonNegativeInt(process.env.CAPTCHA_REQUIRE_RISK_SCORE, 45)
  },

  // In-Memory Rate Limiting
  rateLimit: {
    generalWindowMs: parsePositiveInt(process.env.RATE_LIMIT_GENERAL_WINDOW_MS || process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
    generalMax: parsePositiveInt(process.env.RATE_LIMIT_GENERAL_MAX || process.env.RATE_LIMIT_MAX_REQUESTS, 300)
  }
};

module.exports = securityConfig;
