const crypto = require('crypto');

const seenNonces = new Map();
const rateBuckets = new Map();

function sanitizeHeader(val) {
  return String(val || '')
    .replace(/[\r\n\0]+/g, ' ')
    .trim()
    .slice(0, 250);
}

function extractEmail(raw) {
  const cleaned = sanitizeHeader(raw);
  const match = cleaned.match(/<([^<>]+)>/);
  return (match ? match[1] : cleaned).trim().toLowerCase();
}

function isValidEmail(raw) {
  const email = extractEmail(raw);
  return Boolean(email && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email));
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  // Hash both inputs with SHA-256 so buffer length never leaks secret length via early return
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function purgeOldEntries(now) {
  for (const [k, exp] of seenNonces.entries()) {
    if (exp <= now) seenNonces.delete(k);
  }
  for (const [ip, bucket] of rateBuckets.entries()) {
    if (bucket.resetAt <= now) rateBuckets.delete(ip);
  }
}

/**
 * Enforces sliding 1-minute request quota per client IP on the relay endpoint.
 */
function checkRelayRateLimit(req) {
  const now = Date.now();
  if (seenNonces.size > 5000 || rateBuckets.size > 2000) purgeOldEntries(now);

  const maxPerMin = Number.parseInt(process.env.MAIL_RATE_LIMIT_PER_MIN, 10) || 60;
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
    .split(',')[0]
    .trim();

  const existing = rateBuckets.get(ip);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
    return { allowed: true };
  }
  existing.count += 1;
  if (existing.count > maxPerMin) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
    };
  }
  return { allowed: true };
}

/**
 * Verifies Bearer secret + HMAC-SHA256(timestamp.nonce.rawBody) + timestamp window + nonce uniqueness.
 * Fails closed if MAIL_RELAY_SECRET is missing or shorter than 32 characters.
 */
function verifyRelayRequest(req, rawBodyStr) {
  const secret = process.env.MAIL_RELAY_SECRET || '';
  if (!secret || secret.length < 32) {
    return { ok: false, status: 503, message: 'Mail relay secret is not securely configured.' };
  }

  const authHeader = String(req.headers.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!bearerToken || !timingSafeEqualStr(bearerToken, secret)) {
    return { ok: false, status: 401, message: 'Unauthorized relay request.' };
  }

  const timestamp = String(req.headers['x-mail-timestamp'] || '').trim();
  const nonce = String(req.headers['x-mail-nonce'] || '').trim();
  const signature = String(req.headers['x-mail-signature'] || '').trim();

  if (!timestamp || !nonce || !signature || nonce.length < 16 || nonce.length > 128) {
    return { ok: false, status: 401, message: 'Missing or invalid request signature metadata.' };
  }

  const tsNum = Number(timestamp);
  const maxDriftMs = Number.parseInt(process.env.MAIL_MAX_DRIFT_MS, 10) || 60_000;
  const now = Date.now();
  if (!Number.isFinite(tsNum) || Math.abs(now - tsNum) > maxDriftMs) {
    return { ok: false, status: 401, message: 'Signed request timestamp expired.' };
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${nonce}.${rawBodyStr}`)
    .digest('hex');

  if (!timingSafeEqualStr(expectedSig, signature)) {
    return { ok: false, status: 401, message: 'HMAC signature verification failed.' };
  }

  if (seenNonces.has(nonce)) {
    return { ok: false, status: 409, message: 'Duplicate replay request rejected.' };
  }
  if (seenNonces.size >= 10000) {
    purgeOldEntries(now);
    while (seenNonces.size >= 10000) {
      const oldestNonce = seenNonces.keys().next().value;
      if (!oldestNonce) break;
      seenNonces.delete(oldestNonce);
    }
  }
  seenNonces.set(nonce, now + maxDriftMs * 2);

  return { ok: true };
}

/**
 * Validates and sanitizes outbound mail fields before passing to Nodemailer or fallback HTTP providers.
 */
function validateAndSanitizeMailPayload(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, message: 'Request body must be JSON.' };
  }

  const rawTo = Array.isArray(body.to)
    ? body.to
    : typeof body.to === 'string'
    ? body.to.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  if (rawTo.length === 0 || rawTo.length > 5) {
    return { ok: false, status: 400, message: 'Between 1 and 5 valid recipients are required.' };
  }

  const cleanTo = rawTo.map(sanitizeHeader);
  if (!cleanTo.every(isValidEmail)) {
    return { ok: false, status: 400, message: 'One or more recipient email addresses are invalid.' };
  }

  const subject = sanitizeHeader(body.subject);
  if (!subject) {
    return { ok: false, status: 400, message: 'Email subject is required.' };
  }

  const html = typeof body.html === 'string' ? body.html : '';
  const text = typeof body.text === 'string' ? body.text : '';
  if (!html && !text) {
    return { ok: false, status: 400, message: 'Either html or text body is required.' };
  }
  if (Buffer.byteLength(html, 'utf8') > 512 * 1024 || Buffer.byteLength(text, 'utf8') > 256 * 1024) {
    return { ok: false, status: 413, message: 'Email body exceeds maximum allowed size.' };
  }

  const from = body.from ? sanitizeHeader(body.from) : undefined;
  if (from && !isValidEmail(from)) {
    return { ok: false, status: 400, message: 'Invalid from email address.' };
  }
  const replyTo = body.replyTo ? sanitizeHeader(body.replyTo) : undefined;
  if (replyTo && !isValidEmail(replyTo)) {
    return { ok: false, status: 400, message: 'Invalid replyTo email address.' };
  }

  const attachments = [];
  if (Array.isArray(body.attachments)) {
    if (body.attachments.length > 3) {
      return { ok: false, status: 400, message: 'Maximum 3 attachments allowed.' };
    }
    for (const att of body.attachments) {
      if (!att || typeof att.contentBase64 !== 'string' || !att.contentBase64) continue;
      if (att.contentBase64.length > 1.5 * 1024 * 1024) {
        return { ok: false, status: 413, message: 'Attachment exceeds maximum allowed size.' };
      }
      const safeFilename = String(att.filename || 'attachment.bin')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 80);
      attachments.push({
        filename: safeFilename,
        content: Buffer.from(att.contentBase64, 'base64'),
        contentType: typeof att.contentType === 'string' ? sanitizeHeader(att.contentType) : undefined
      });
    }
  }

  return {
    ok: true,
    mail: {
      from,
      to: cleanTo.join(', '),
      replyTo,
      subject,
      html: html || undefined,
      text: text || undefined,
      attachments
    }
  };
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

module.exports = {
  sanitizeHeader,
  extractEmail,
  isValidEmail,
  timingSafeEqualStr,
  checkRelayRateLimit,
  verifyRelayRequest,
  validateAndSanitizeMailPayload,
  sendJson
};
