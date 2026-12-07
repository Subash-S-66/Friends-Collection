const {
  sendJson,
  checkRelayRateLimit,
  verifyRelayRequest,
  validateAndSanitizeMailPayload
} = require('../lib/security');
const { dispatchMailWithFallback } = require('../lib/providers');

const MAX_BODY_BYTES = 6 * 1024 * 1024; // 6MB cap (supports 3 x 1.5MB attachments + HTML/text)

function assertBodySize(str) {
  if (Buffer.byteLength(str, 'utf8') > MAX_BODY_BYTES) {
    const err = new Error('Payload too large');
    err.statusCode = 413;
    throw err;
  }
  return str;
}

async function readRawBody(req) {
  if (typeof req.rawBody === 'string') return assertBodySize(req.rawBody);
  if (Buffer.isBuffer(req.rawBody)) return assertBodySize(req.rawBody.toString('utf8'));
  if (typeof req.body === 'string') return assertBodySize(req.body);

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  if (chunks.length > 0) {
    return Buffer.concat(chunks).toString('utf8');
  }
  if (req.body && typeof req.body === 'object') {
    return assertBodySize(JSON.stringify(req.body));
  }
  return '';
}

async function handler(req, res, customProviders = null) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { success: false, message: 'Method not allowed' });
  }

  let rawBodyStr;
  try {
    rawBodyStr = await readRawBody(req);
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { success: false, message: err.message });
  }

  // Authenticate BEFORE per-caller rate limit so spoofed unauthenticated requests cannot exhaust real sender buckets
  const authCheck = verifyRelayRequest(req, rawBodyStr);
  if (!authCheck.ok) {
    return sendJson(res, authCheck.status, { success: false, message: authCheck.message });
  }

  const rl = checkRelayRateLimit(req);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSeconds));
    return sendJson(res, 429, { success: false, message: 'Mail relay rate limit exceeded.' });
  }

  let parsedBody;
  try {
    parsedBody = rawBodyStr ? JSON.parse(rawBodyStr) : {};
  } catch {
    return sendJson(res, 400, { success: false, message: 'Invalid JSON request payload.' });
  }

  const validated = validateAndSanitizeMailPayload(parsedBody);
  if (!validated.ok) {
    return sendJson(res, validated.status, { success: false, message: validated.message });
  }

  try {
    const result = await dispatchMailWithFallback(validated.mail, customProviders);
    return sendJson(res, 200, {
      success: true,
      provider: result.provider,
      messageId: result.messageId
    });
  } catch (err) {
    console.error('[Mail Relay Error]', err.message);
    return sendJson(res, 502, {
      success: false,
      message: 'Failed to dispatch email via available providers.'
    });
  }
}

module.exports = (req, res) => handler(req, res);
module.exports.config = { api: { bodyParser: false } };
module.exports.handler = handler;
