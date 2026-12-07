const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { auth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const { adminLimiter } = require('../middleware/rateLimiter');
const RiskProfile = require('../models/RiskProfile');
const AuditLog = require('../models/AuditLog');
const securityConfig = require('../config/securityConfig');
const {
  normalizePhone,
  normalizeEmail,
  normalizeAddress,
  parsePagination,
  escapeRegex
} = require('../utils/securityHelpers');
const { logAudit } = require('../utils/auditLogger');
const { getDynamicCheckoutPolicy } = require('../utils/riskEngine');

// @desc    Get active non-secret checkout/COD/OTP security configuration thresholds
// @route   GET /api/security/admin/policy
router.get('/admin/policy', auth, admin, adminLimiter, async (req, res, next) => {
  try {
    const dynamicCheckout = await getDynamicCheckoutPolicy();
    res.json({
      otp: {
        ttlMinutes: securityConfig.otp.ttlMinutes,
        resendCooldownSeconds: securityConfig.otp.resendCooldownSeconds,
        maxVerifyAttempts: securityConfig.otp.maxVerifyAttempts,
        maxRequestsPerWindow: securityConfig.otp.maxRequestsPerWindow,
        requestWindowMinutes: securityConfig.otp.requestWindowMinutes
      },
      checkout: securityConfig.checkout,
      cod: {
        ...securityConfig.cod,
        ...dynamicCheckout
      },
      captcha: {
        enabled: securityConfig.captcha.enabled,
        requireOnRiskScore: securityConfig.captcha.requireOnRiskScore
      }
    });
  } catch (err) {
    next(err);
  }
});

// @desc    List flagged/blocked customer/address risk profiles
// @route   GET /api/security/admin/risk-profiles
router.get('/admin/risk-profiles', auth, admin, adminLimiter, async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 100 });
    const query = {};
    if (req.query.onlyFlagged === 'true') {
      query.$or = [{ isFlagged: true }, { codDisabled: true }, { isBlocked: true }];
    }
    if (req.query.search && String(req.query.search).trim()) {
      const escaped = escapeRegex(String(req.query.search).trim().slice(0, 80));
      query.identifierValue = { $regex: escaped, $options: 'i' };
    }
    const [profiles, total] = await Promise.all([
      RiskProfile.find(query).sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
      RiskProfile.countDocuments(query)
    ]);
    res.json({ profiles, page, pages: Math.ceil(total / limit), total });
  } catch (err) {
    next(err);
  }
});

// @desc    Create or update a RiskProfile flag / COD disable / cooldown
// @route   POST /api/security/admin/risk-profiles
router.post('/admin/risk-profiles', auth, admin, adminLimiter, async (req, res, next) => {
  try {
    const {
      identifierType,
      identifierValue,
      address,
      isFlagged,
      codDisabled,
      isBlocked,
      cooldownMinutes,
      flagReason
    } = req.body;

    if (!['phone', 'email', 'address', 'user'].includes(identifierType)) {
      return res.status(400).json({ message: 'Invalid identifierType (phone, email, address, user).' });
    }

    let normalizedValue = String(identifierValue || '').trim();
    if (identifierType === 'phone') {
      const pNorm = normalizePhone(normalizedValue);
      if (!pNorm.valid) return res.status(400).json({ message: pNorm.error });
      normalizedValue = pNorm.phone10;
    } else if (identifierType === 'email') {
      const eNorm = normalizeEmail(normalizedValue);
      if (!eNorm.valid) return res.status(400).json({ message: eNorm.error });
      normalizedValue = eNorm.email;
    } else if (identifierType === 'address' && address && typeof address === 'object') {
      normalizedValue = normalizeAddress(address).fingerprint;
    }

    if (!normalizedValue) {
      return res.status(400).json({ message: 'identifierValue is required.' });
    }

    const update = {
      updatedBy: req.user._id,
      ...(typeof isFlagged === 'boolean' ? { isFlagged } : {}),
      ...(typeof codDisabled === 'boolean' ? { codDisabled } : {}),
      ...(typeof isBlocked === 'boolean' ? { isBlocked } : {}),
      ...(flagReason !== undefined ? { flagReason: String(flagReason).trim().slice(0, 250) } : {})
    };

    if (cooldownMinutes !== undefined) {
      const mins = Number(cooldownMinutes);
      update.cooldownUntil = mins > 0 ? new Date(Date.now() + Math.min(mins, 43200) * 60 * 1000) : null;
    }

    const profile = await RiskProfile.findOneAndUpdate(
      { identifierType, identifierValue: normalizedValue },
      { $setOnInsert: { identifierType, identifierValue: normalizedValue }, $set: update },
      { upsert: true, new: true }
    );

    await logAudit({
      req,
      action: 'ADMIN_UPSERT_RISK_PROFILE',
      targetType: 'risk_profile',
      targetId: `${identifierType}:${normalizedValue}`,
      details: { codDisabled: profile.codDisabled, isFlagged: profile.isFlagged, isBlocked: profile.isBlocked }
    });

    res.json({ success: true, profile });
  } catch (err) {
    next(err);
  }
});

// @desc    Remove / clear a risk profile entry
// @route   DELETE /api/security/admin/risk-profiles/:id
router.delete('/admin/risk-profiles/:id', auth, admin, adminLimiter, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid risk profile ID' });
    }
    const deleted = await RiskProfile.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Risk profile not found' });

    await logAudit({
      req,
      action: 'ADMIN_DELETE_RISK_PROFILE',
      targetType: 'risk_profile',
      targetId: `${deleted.identifierType}:${deleted.identifierValue}`
    });

    res.json({ success: true, message: 'Risk profile removed.' });
  } catch (err) {
    next(err);
  }
});

// @desc    Get bounded paginated audit logs for admin review
// @route   GET /api/security/admin/audit-logs
router.get('/admin/audit-logs', auth, admin, adminLimiter, async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 30, maxLimit: 100 });
    const query = {};
    if (req.query.action) query.action = String(req.query.action).trim().slice(0, 80);
    if (req.query.status) query.status = String(req.query.status).trim().slice(0, 30);

    const [logs, total] = await Promise.all([
      AuditLog.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      AuditLog.countDocuments(query)
    ]);
    res.json({ logs, page, pages: Math.ceil(total / limit), total });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
