const crypto = require('crypto');
const securityConfig = require('../config/securityConfig');

/**
 * Normalizes and validates mobile numbers (Indian 10-digit + configurable +91/91 country codes).
 * Returns { valid, phone10, e164, hash, error }.
 */
const normalizePhone = (rawPhone) => {
  if (rawPhone === undefined || rawPhone === null) {
    return { valid: false, phone10: '', e164: '', hash: '', error: 'Mobile number is required.' };
  }
  const str = String(rawPhone).trim();
  // Reject alphabetic characters or suspicious control sequences
  if (/[a-zA-Z]/.test(str)) {
    return { valid: false, phone10: '', e164: '', hash: '', error: 'Mobile number contains invalid characters.' };
  }
  let digits = str.replace(/[\s\-().+]/g, '');
  // Handle leading country code 91 or 0
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  } else if (digits.length > 10) {
    return {
      valid: false,
      phone10: '',
      e164: '',
      hash: '',
      error: 'Unsupported country code or mobile number length. Please use a valid 10-digit Indian mobile number (+91).'
    };
  }

  if (!/^[6-9]\d{9}$/.test(digits)) {
    return {
      valid: false,
      phone10: '',
      e164: '',
      hash: '',
      error: 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.'
    };
  }

  const hash = crypto
    .createHmac('sha256', securityConfig.otp.hashSecret)
    .update(`phone:${digits}`)
    .digest('hex');

  return {
    valid: true,
    phone10: digits,
    e164: `+91${digits}`,
    hash,
    error: ''
  };
};

/**
 * Validates and normalizes an Indian 6-digit PIN code.
 */
const normalizePincode = (rawPin) => {
  const digits = String(rawPin || '').trim().replace(/\s+/g, '');
  if (!/^[1-9]\d{5}$/.test(digits)) {
    return { valid: false, pincode: '', error: 'Please enter a valid 6-digit Indian PIN code.' };
  }
  return { valid: true, pincode: digits, error: '' };
};

/**
 * Normalizes a delivery address and creates a stable SHA-256 fingerprint.
 */
const normalizeAddress = (addr = {}) => {
  const street = String(addr.street || '').trim().replace(/\s+/g, ' ');
  const city = String(addr.city || '').trim().replace(/\s+/g, ' ');
  const state = String(addr.state || '').trim().replace(/\s+/g, ' ');
  const pinResult = normalizePincode(addr.pincode);

  const canonical = [
    street.toLowerCase().replace(/[^a-z0-9]/g, ''),
    city.toLowerCase().replace(/[^a-z0-9]/g, ''),
    state.toLowerCase().replace(/[^a-z0-9]/g, ''),
    pinResult.pincode
  ].join('|');

  const fingerprint = crypto
    .createHmac('sha256', securityConfig.otp.hashSecret)
    .update(`addr:${canonical}`)
    .digest('hex');

  return {
    valid: Boolean(street.length >= 5 && city.length >= 2 && state.length >= 2 && pinResult.valid),
    street,
    city,
    state,
    pincode: pinResult.pincode,
    pincodeError: pinResult.error,
    fingerprint
  };
};

/**
 * Normalizes and validates email addresses.
 */
const normalizeEmail = (rawEmail) => {
  const email = String(rawEmail || '').trim().toLowerCase();
  // Reject header injection characters and validate standard email structure
  if (!email || /[\r\n\0\s]/.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { valid: false, email: '', error: 'Please enter a valid email address.' };
  }
  return { valid: true, email, error: '' };
};

/**
 * Hashes an OTP or reset code with HMAC-SHA256 so raw OTPs are never persisted in MongoDB.
 */
const hashOtp = (otp, scope = 'otp') => {
  return crypto
    .createHmac('sha256', securityConfig.otp.hashSecret)
    .update(`${scope}:${String(otp).trim()}`)
    .digest('hex');
};

/**
 * Timing-safe verification of a submitted OTP against a stored HMAC hash (or legacy plaintext).
 */
const verifyOtpHash = (submittedOtp, storedValue, scope = 'otp') => {
  if (!submittedOtp || !storedValue) return false;
  const candidate = /^[a-f0-9]{64}$/i.test(storedValue)
    ? hashOtp(submittedOtp, scope)
    : String(submittedOtp).trim();
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(String(storedValue), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

/**
 * Strips CR/LF/NUL bytes to eliminate email header injection vulnerabilities.
 */
const sanitizeEmailHeader = (value) => {
  return String(value || '')
    .replace(/[\r\n\0]+/g, ' ')
    .trim()
    .slice(0, 250);
};

/**
 * Escapes HTML special characters for safe interpolation into HTML templates.
 */
const escapeHtml = (str) => {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

/**
 * Sanitizes rich HTML for email campaigns / previews iteratively to defeat nested-tag,
 * slash-attribute, style-expression, and entity-encoded javascript:/data: XSS bypasses.
 */
const sanitizeCampaignHtml = (html) => {
  if (!html || typeof html !== 'string') return '';
  let out = html;
  let prev;
  // Iteratively strip dangerous paired & void tags until fixed-point (blocks <scri<script></script>pt>)
  do {
    prev = out;
    out = out
      .replace(/<\s*(script|iframe|object|embed|applet|meta|link|base|form|svg|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
      .replace(/<\s*\/?\s*(script|iframe|object|embed|applet|meta|link|base|form|svg|style)\b[^>]*\/?>/gi, '');
  } while (out !== prev);

  // Strip event handlers (handles whitespace or '/' delimiters like <details/open/ontoggle=...>)
  out = out.replace(/([\s/])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi, '$1');

  // Decode numeric/hex HTML entities in URL attributes before checking scheme against javascript:/vbscript:/data:text/html
  out = out.replace(
    /(href|src|action|formaction|xlink:href|poster|srcset)\s*=\s*(["']?)([\s\S]*?)(\2)(?=[\s/>]|$)/gi,
    (full, attr, quote, val) => {
      const decoded = val
        .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCharCode(parseInt(h, 16) || 0))
        .replace(/&#(\d+);?/g, (_, d) => String.fromCharCode(parseInt(d, 10) || 0))
        .replace(/[\s\u0000-\u001f]+/g, '')
        .toLowerCase();
      if (/^(javascript:|vbscript:|data:text\/html|data:application\/)/i.test(decoded)) {
        return `${attr}=${quote}#blocked:${quote}`;
      }
      return full;
    }
  );

  // Neutralize CSS expression() or javascript: url() inside inline style attributes
  out = out.replace(/style\s*=\s*(["'])([\s\S]*?)\1/gi, (_, quote, styleVal) => {
    const cleaned = styleVal
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/url\s*\(\s*["']?\s*(javascript:|vbscript:|data:text\/html)[^)]*\)/gi, 'url(#blocked)');
    return `style=${quote}${cleaned}${quote}`;
  });

  return out;
};

/**
 * Validates external URLs (tracking links, CTA links) to allow only http(s) or relative paths.
 */
const sanitizeHttpUrl = (url, { allowRelative = false } = {}) => {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (allowRelative && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
};

/**
 * Escapes special regex characters to prevent ReDoS on MongoDB $regex searches.
 */
const escapeRegex = (str) => {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

/**
 * Parses bounded pagination parameters safely.
 */
const parsePagination = (query = {}, { defaultLimit = 20, maxLimit = 100 } = {}) => {
  const rawPage = Number.parseInt(query.page, 10);
  const rawLimit = Number.parseInt(query.limit, 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.min(rawPage, 10000) : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, maxLimit) : defaultLimit;
  const skip = (page - 1) * limit;
  return { page, limit, skip };
};

const maskPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '****';
  return `${'*'.repeat(Math.max(2, digits.length - 4))}${digits.slice(-4)}`;
};

const maskEmail = (email) => {
  const s = String(email || '');
  const idx = s.indexOf('@');
  if (idx <= 1) return '***';
  return `${s[0]}***${s.slice(idx - 1)}`;
};

const isTrustedClientOrigin = (rawOrigin) => {
  if (!rawOrigin || typeof rawOrigin !== 'string') return true;
  let parsed;
  try {
    parsed = new URL(rawOrigin.trim());
  } catch {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return true;
  }

  // Exact match against configured CLIENT_URL and comma-separated ALLOWED_ORIGINS
  const rawConfigured = [
    process.env.CLIENT_URL || '',
    ...(process.env.ALLOWED_ORIGINS || '').split(',')
  ]
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);

  for (const entry of rawConfigured) {
    try {
      const normalized = entry.includes('://') ? entry : `https://${entry}`;
      const u = new URL(normalized);
      if (u.hostname.toLowerCase() === hostname) {
        return true;
      }
    } catch {
      // ignore malformed env entries
    }
  }

  // Allow production and Vercel preview/branch deployments for Friends Collection
  if (/^friends-collection[a-z0-9-]*\.vercel\.app$/i.test(hostname)) {
    return true;
  }

  return false;
};

module.exports = {
  normalizePhone,
  normalizePincode,
  normalizeAddress,
  normalizeEmail,
  hashOtp,
  verifyOtpHash,
  sanitizeEmailHeader,
  escapeHtml,
  sanitizeCampaignHtml,
  sanitizeHttpUrl,
  escapeRegex,
  parsePagination,
  maskPhone,
  maskEmail,
  isTrustedClientOrigin
};
