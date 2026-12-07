const AuditLog = require('../models/AuditLog');

const REDACT_KEYS = new Set([
  'password',
  'otp',
  'code',
  'token',
  'secret',
  'signature',
  'razorpay_signature',
  'authorization',
  'cookie'
]);

const redactObject = (input, depth = 0) => {
  if (depth > 4 || input === null || input === undefined) return input;
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => redactObject(item, depth + 1));
  }
  if (typeof input === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (REDACT_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactObject(v, depth + 1);
      }
    }
    return out;
  }
  if (typeof input === 'string' && input.length > 300) {
    return `${input.slice(0, 300)}...`;
  }
  return input;
};

/**
 * Records an immutable audit trail entry without throwing into caller flow.
 */
const logAudit = async ({
  req = null,
  actorId = null,
  actorRole = null,
  action,
  targetType,
  targetId = '',
  status = 'success',
  details = {}
}) => {
  try {
    const resolvedActorId = actorId || req?.user?._id || null;
    const resolvedRole = actorRole || req?.user?.role || (resolvedActorId ? 'user' : 'guest');
    await AuditLog.create({
      actorId: resolvedActorId,
      actorRole: resolvedRole,
      action,
      targetType,
      targetId: String(targetId || ''),
      status,
      ip: req ? String(req.ip || req.socket?.remoteAddress || '').slice(0, 64) : '',
      userAgent: req ? String(req.headers?.['user-agent'] || '').slice(0, 200) : '',
      details: redactObject(details)
    });
  } catch (err) {
    console.warn('[AuditLog] Failed to record audit entry:', err.message);
  }
};

module.exports = { logAudit };
