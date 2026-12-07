const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { validationResult } = require('express-validator');
const User = require('../models/User');
const VerificationToken = require('../models/VerificationToken');
const securityConfig = require('../config/securityConfig');
const {
  normalizeEmail,
  normalizePhone,
  normalizePincode,
  hashOtp,
  verifyOtpHash,
  maskEmail
} = require('../utils/securityHelpers');
const { logAudit } = require('../utils/auditLogger');
const {
  sendVerificationTokenEmail,
  sendForgotPasswordOtpEmail,
  sendAccountVerificationEmail,
  sendOldEmailChangeOtp,
  sendNewEmailChangeOtp
} = require('../utils/emailService');

const generateSecureOtp = () => crypto.randomInt(100000, 1000000).toString();

const getClearCookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
  path: '/'
});

const getCookieOptions = () => ({
  ...getClearCookieOptions(),
  maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
});

// Bounded in-memory cooldown tracker so resendVerification / forgotPasswordRequest return
// identical cooldown timing & 429 behavior for BOTH existing and non-existing emails (zero enumeration).
const nonEnumCooldownMap = new Map();
const checkNonEnumCooldown = (scope, email, cooldownMs) => {
  if (cooldownMs <= 0) return { blocked: false };
  const now = Date.now();
  if (nonEnumCooldownMap.size > 10000) {
    for (const [k, exp] of nonEnumCooldownMap.entries()) {
      if (exp <= now) nonEnumCooldownMap.delete(k);
    }
    if (nonEnumCooldownMap.size > 10000) {
      const oldestKey = nonEnumCooldownMap.keys().next().value;
      if (oldestKey) nonEnumCooldownMap.delete(oldestKey);
    }
  }
  const key = `${scope}:${email}`;
  const expiresAt = nonEnumCooldownMap.get(key);
  if (expiresAt && expiresAt > now) {
    return { blocked: true, retryAfterSeconds: Math.max(1, Math.ceil((expiresAt - now) / 1000)) };
  }
  return { blocked: false, key };
};
const recordNonEnumCooldown = (scope, email, cooldownMs) => {
  if (cooldownMs > 0) {
    nonEnumCooldownMap.set(`${scope}:${email}`, Date.now() + cooldownMs);
  }
};

const generateToken = (userOrId) => {
  const id = userOrId && userOrId._id ? userOrId._id : userOrId;
  const tokenVersion = typeof userOrId?.tokenVersion === 'number' ? userOrId.tokenVersion : 0;
  const isAdmin = userOrId?.role === 'admin';
  const expiresIn = isAdmin
    ? (process.env.ADMIN_JWT_EXPIRE || '1d')
    : (process.env.JWT_EXPIRE || securityConfig.auth.jwtExpiry || '7d');

  return jwt.sign(
    { id, tokenVersion, role: userOrId?.role || 'user' },
    process.env.JWT_SECRET,
    { expiresIn }
  );
};

const sendAuthResponse = (user, statusCode, res, extraFields = {}) => {
  const token = generateToken(user);
  res.cookie('token', token, getCookieOptions());
  return res.status(statusCode).json({
    token,
    user,
    ...extraFields
  });
};

/**
 * Shared helper to issue an HMAC-hashed OTP challenge with resend cooldown enforcement.
 */
const issueOtpChallenge = async ({
  email,
  typesToClear,
  type,
  scope = type,
  metadata = {},
  bypassCooldown = false
}) => {
  const cleanEmail = email.trim().toLowerCase();
  const cooldownMs = securityConfig.otp.resendCooldownSeconds * 1000;

  if (!bypassCooldown && cooldownMs > 0) {
    const recent = await VerificationToken.findOne({
      email: cleanEmail,
      type: { $in: Array.isArray(typesToClear) ? typesToClear : [type] },
      used: false,
      expiresAt: { $gt: new Date() }
    }).sort({ createdAt: -1 });

    if (recent && recent.lastSentAt) {
      const elapsed = Date.now() - new Date(recent.lastSentAt).getTime();
      if (elapsed < cooldownMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
        return { cooldownBlocked: true, retryAfterSeconds };
      }
    }
  }

  const rawOtp = generateSecureOtp();
  const expiresAt = new Date(Date.now() + securityConfig.otp.ttlMinutes * 60 * 1000);

  await VerificationToken.deleteMany({
    email: cleanEmail,
    type: { $in: Array.isArray(typesToClear) ? typesToClear : [type] }
  });

  await VerificationToken.create({
    email: cleanEmail,
    token: hashOtp(rawOtp, scope),
    type,
    maxAttempts: securityConfig.otp.maxVerifyAttempts,
    lastSentAt: new Date(),
    metadata,
    expiresAt
  });

  return { cooldownBlocked: false, rawOtp, expiresAt };
};

/**
 * Shared helper for atomic, timing-safe verification of HMAC-hashed OTP challenges.
 * Prevents concurrent race-condition brute-forcing and OTP replay (TOCTOU safe).
 */
const verifyOtpChallenge = async ({ email, types, submittedOtp, scope }) => {
  const cleanEmail = email.trim().toLowerCase();
  const cleanOtp = String(submittedOtp || '').trim();
  const fallbackMaxAttempts = securityConfig.otp.maxVerifyAttempts;
  const typeList = Array.isArray(types) ? types : [types];
  const now = new Date();

  const latest = await VerificationToken.findOne({
    email: cleanEmail,
    type: { $in: typeList },
    used: false,
    expiresAt: { $gt: now }
  }).sort({ createdAt: -1 }).lean();

  if (!latest) {
    return {
      ok: false,
      status: 400,
      message: 'Invalid or expired verification code. Please request a new code.'
    };
  }

  const allowedAttempts = latest.maxAttempts || fallbackMaxAttempts;

  // Atomically claim one attempt slot before comparing HMAC digest
  const claimed = await VerificationToken.findOneAndUpdate(
    {
      _id: latest._id,
      used: false,
      expiresAt: { $gt: now },
      attempts: { $lt: allowedAttempts }
    },
    { $inc: { attempts: 1 } },
    { new: true }
  );

  if (!claimed) {
    await VerificationToken.updateOne({ _id: latest._id, attempts: { $gte: allowedAttempts } }, { $set: { used: true } });
    return {
      ok: false,
      status: 400,
      message: 'Too many incorrect attempts or code already used. Please request a new code.'
    };
  }

  const isMatch = verifyOtpHash(cleanOtp, claimed.token, scope);
  if (!isMatch) {
    if (claimed.attempts >= allowedAttempts) {
      await VerificationToken.updateOne({ _id: claimed._id }, { $set: { used: true } });
      return {
        ok: false,
        status: 400,
        message: 'Too many incorrect attempts. This verification code has been invalidated for security. Please request a new code.'
      };
    }
    const remaining = allowedAttempts - claimed.attempts;
    return {
      ok: false,
      status: 400,
      message: `Invalid verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
    };
  }

  // Atomically consume single-use token (blocks concurrent duplicate redemption)
  const consumed = await VerificationToken.findOneAndUpdate(
    { _id: claimed._id, used: false },
    { $set: { used: true } },
    { new: true }
  );
  if (!consumed) {
    return {
      ok: false,
      status: 400,
      message: 'This verification code has already been used. Please request a new code.'
    };
  }
  return { ok: true, record: consumed };
};

// @desc    Register user - sends 6-digit verification code & verification link
// @route   POST /api/auth/register
exports.register = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: errors.array()[0].msg });
    }

    const { name, email, phone, password } = req.body;
    const emailNorm = normalizeEmail(email);
    if (!emailNorm.valid) {
      return res.status(400).json({ message: emailNorm.error });
    }
    const cleanEmail = emailNorm.email;

    let cleanPhone;
    if (phone && String(phone).trim()) {
      const phoneNorm = normalizePhone(phone);
      if (!phoneNorm.valid) {
        return res.status(400).json({ message: phoneNorm.error });
      }
      cleanPhone = phoneNorm.phone10;
    }

    const existingUser = await User.findOne({
      $or: [
        { email: cleanEmail },
        ...(cleanPhone ? [{ phone: cleanPhone }] : [])
      ]
    });

    if (existingUser) {
      // Prevent account enumeration: if already verified, do not mutate and return generic response
      if (existingUser.isVerified !== false) {
        return res.status(200).json({
          requireVerification: true,
          message: 'If this email is eligible for registration, a verification code has been dispatched to your inbox.',
          email: cleanEmail
        });
      }
      // Unverified pending account for same email: refresh name/password safely
      if (existingUser.email === cleanEmail) {
        existingUser.name = name.trim().slice(0, 100);
        existingUser.password = password;
        if (cleanPhone) existingUser.phone = cleanPhone;
        await existingUser.save();
      } else {
        return res.status(200).json({
          requireVerification: true,
          message: 'If this email is eligible for registration, a verification code has been dispatched to your inbox.',
          email: cleanEmail
        });
      }
    } else {
      await User.create({
        name: name.trim().slice(0, 100),
        email: cleanEmail,
        phone: cleanPhone,
        password,
        isVerified: false
      });
    }

    const challenge = await issueOtpChallenge({
      email: cleanEmail,
      typesToClear: ['signup', 'register', 'verify-email'],
      type: 'verify-email',
      scope: 'verify-email'
    });

    if (challenge.cooldownBlocked) {
      res.set('Retry-After', String(challenge.retryAfterSeconds));
      return res.status(429).json({
        message: `Please wait ${challenge.retryAfterSeconds} seconds before requesting another verification code.`,
        retryAfterSeconds: challenge.retryAfterSeconds
      });
    }

    recordNonEnumCooldown('verify-email', cleanEmail, securityConfig.otp.resendCooldownSeconds * 1000);

    const token = challenge.rawOtp;
    const clientUrl = process.env.CLIENT_URL || 'https://friends-collection.vercel.app';
    const safeRedirect = req.body.redirect && String(req.body.redirect).startsWith('/') && !String(req.body.redirect).startsWith('//')
      ? `&redirect=${encodeURIComponent(req.body.redirect)}`
      : '';
    const verifyUrl = `${clientUrl}/verify-email?token=${token}&email=${encodeURIComponent(cleanEmail)}${safeRedirect}`;

    try {
      await sendAccountVerificationEmail({
        to: cleanEmail,
        token,
        verifyUrl,
        name: name.trim()
      });
    } catch (mailError) {
      console.error('Mail dispatch warning during registration:', mailError.message);
      return res.status(200).json({
        requireVerification: true,
        mailDeliveryWarning: true,
        message: 'If this email is eligible for registration, a verification code was prepared. If you do not see it shortly, check spam or retry sending.',
        email: cleanEmail
      });
    }

    res.status(200).json({
      requireVerification: true,
      message: 'If this email is eligible for registration, a verification code has been dispatched to your inbox.',
      email: cleanEmail
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Login user
// @route   POST /api/auth/login
exports.login = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: errors.array()[0].msg });
    }

    const { email, password } = req.body;
    const loginIdentifier = (email || '').trim().toLowerCase();

    const adminUsernames = [
      (process.env.ADMIN_USERNAME || 'admin').toLowerCase(),
      'admin'
    ];
    const isAdminUsernameLogin = adminUsernames.includes(loginIdentifier);

    let user;
    if (isAdminUsernameLogin) {
      const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
      // Deterministic lookup: prefer configured ADMIN_EMAIL before role fallback
      if (adminEmail) {
        user = await User.findOne({ email: adminEmail, role: 'admin' }).select('+password +failedLoginAttempts +lockUntil');
      }
      if (!user) {
        user = await User.findOne({ role: 'admin' }).sort({ createdAt: 1 }).select('+password +failedLoginAttempts +lockUntil');
      }
    } else {
      user = await User.findOne({ email: loginIdentifier }).select('+password +failedLoginAttempts +lockUntil');
    }

    // Account-level brute-force lock check (skipped for admin so external IPs cannot DoS admin portal;
    // admin login attempts remain strictly throttled per-IP via loginIpLimiter + loginLimiter)
    if (user && user.role !== 'admin' && user.lockUntil && user.lockUntil > new Date()) {
      const retryAfterSec = Math.max(1, Math.ceil((user.lockUntil.getTime() - Date.now()) / 1000));
      res.set('Retry-After', String(retryAfterSec));
      await logAudit({
        req,
        actorId: user._id,
        actorRole: user.role,
        action: 'LOGIN_LOCKED_ATTEMPT',
        targetType: 'user',
        targetId: user._id,
        status: 'blocked',
        details: { email: maskEmail(user.email) }
      });
      return res.status(429).json({
        message: 'Too many failed sign-in attempts. Account temporarily locked. Please wait or reset your password.'
      });
    }

    if (!user || !(await user.comparePassword(password))) {
      if (user && user.role !== 'admin') {
        const nextFails = (user.failedLoginAttempts || 0) + 1;
        const update = { failedLoginAttempts: nextFails };
        if (nextFails >= securityConfig.auth.maxFailedLoginsPerAccount) {
          update.lockUntil = new Date(Date.now() + securityConfig.auth.accountLockMinutes * 60 * 1000);
        }
        await User.updateOne({ _id: user._id }, { $set: update });
      }
      return res.status(401).json({ message: 'Invalid email/username or password' });
    }

    if (user.failedLoginAttempts > 0 || user.lockUntil) {
      await User.updateOne({ _id: user._id }, { $set: { failedLoginAttempts: 0, lockUntil: null } });
    }

    if (user.role !== 'admin' && user.isVerified === false) {
      return res.status(403).json({
        message: 'Please verify your email address to log in.',
        requireVerification: true,
        email: user.email
      });
    }

    return sendAuthResponse(user, 200, res);
  } catch (error) {
    next(error);
  }
};

// @desc    Get current user
// @route   GET /api/auth/me
exports.getMe = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id);
    res.json(user);
  } catch (error) {
    next(error);
  }
};

// @desc    Update profile
// @route   PUT /api/auth/profile
exports.updateProfile = async (req, res, next) => {
  try {
    const { name, phone, secondaryPhone, gstNumber, address } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (name && typeof name === 'string') user.name = name.trim().slice(0, 100);
    if (phone !== undefined) {
      const p = String(phone || '').trim();
      if (!p) {
        user.phone = '';
      } else {
        const phoneNorm = normalizePhone(p);
        if (!phoneNorm.valid) return res.status(400).json({ message: phoneNorm.error });
        user.phone = phoneNorm.phone10;
      }
    }
    if (secondaryPhone !== undefined) {
      const sp = String(secondaryPhone || '').trim();
      if (!sp) {
        user.secondaryPhone = '';
      } else {
        const secNorm = normalizePhone(sp);
        if (!secNorm.valid) return res.status(400).json({ message: secNorm.error });
        user.secondaryPhone = secNorm.phone10;
      }
    }
    if (gstNumber !== undefined) user.gstNumber = String(gstNumber || '').trim().toUpperCase().slice(0, 20);

    if (address && address.street && address.city && address.pincode) {
      const pinNorm = normalizePincode(address.pincode);
      if (!pinNorm.valid) return res.status(400).json({ message: pinNorm.error });
      const cleanStreet = String(address.street).trim().slice(0, 200);
      const cleanCity = String(address.city).trim().slice(0, 80);
      const cleanState = String(address.state || '').trim().slice(0, 80);
      const cleanPincode = pinNorm.pincode;
      const cleanLabel = String(address.label || 'Home').trim().slice(0, 40);
      const cleanGst = address.gstNumber ? String(address.gstNumber).trim().toUpperCase().slice(0, 20) : (user.gstNumber || '');

      const existingIdx = user.savedAddresses.findIndex(
        (a) => a.street?.toLowerCase() === cleanStreet.toLowerCase() && a.pincode === cleanPincode
      );

      if (existingIdx >= 0) {
        user.savedAddresses[existingIdx].label = cleanLabel;
        user.savedAddresses[existingIdx].city = cleanCity;
        user.savedAddresses[existingIdx].state = cleanState;
        user.savedAddresses[existingIdx].phone = user.phone || '';
        user.savedAddresses[existingIdx].secondaryPhone = user.secondaryPhone || '';
        user.savedAddresses[existingIdx].gstNumber = cleanGst;
        user.savedAddresses[existingIdx].isDefault = true;
        user.savedAddresses.forEach((a, i) => {
          if (i !== existingIdx) a.isDefault = false;
        });
      } else {
        user.savedAddresses.forEach((a) => {
          a.isDefault = false;
        });
        user.savedAddresses.unshift({
          label: cleanLabel,
          street: cleanStreet,
          city: cleanCity,
          state: cleanState,
          pincode: cleanPincode,
          phone: user.phone || '',
          secondaryPhone: user.secondaryPhone || '',
          gstNumber: cleanGst,
          isDefault: true
        });
      }
    }

    await user.save();
    res.json(user);
  } catch (error) {
    next(error);
  }
};

// @desc    Add saved address
// @route   POST /api/auth/address
exports.addAddress = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const { label, street, city, state, pincode, phone, secondaryPhone, gstNumber, isDefault } = req.body;

    if (!street || !city || !state || !pincode) {
      return res.status(400).json({ message: 'Street, city, state, and PIN code are required.' });
    }
    const pinNorm = normalizePincode(pincode);
    if (!pinNorm.valid) return res.status(400).json({ message: pinNorm.error });

    let validPhone = user.phone || '';
    if (phone && String(phone).trim()) {
      const pNorm = normalizePhone(phone);
      if (!pNorm.valid) return res.status(400).json({ message: pNorm.error });
      validPhone = pNorm.phone10;
    }

    let validSecPhone = user.secondaryPhone || '';
    if (secondaryPhone && String(secondaryPhone).trim()) {
      const spNorm = normalizePhone(secondaryPhone);
      if (!spNorm.valid) return res.status(400).json({ message: spNorm.error });
      validSecPhone = spNorm.phone10;
    }

    if (isDefault) {
      user.savedAddresses.forEach((addr) => (addr.isDefault = false));
    }

    const cleanGst = gstNumber ? String(gstNumber).trim().toUpperCase().slice(0, 20) : (user.gstNumber || '');
    if (cleanGst && !user.gstNumber) {
      user.gstNumber = cleanGst;
    }

    user.savedAddresses.push({
      label: String(label || 'Home').trim().slice(0, 40),
      street: String(street).trim().slice(0, 200),
      city: String(city).trim().slice(0, 80),
      state: String(state).trim().slice(0, 80),
      pincode: pinNorm.pincode,
      phone: validPhone,
      secondaryPhone: validSecPhone,
      gstNumber: cleanGst,
      isDefault: Boolean(isDefault) || user.savedAddresses.length === 0
    });
    await user.save();
    res.json(user.savedAddresses);
  } catch (error) {
    next(error);
  }
};

// @desc    Update / edit saved address
// @route   PUT /api/auth/address/:id
exports.updateAddress = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const addr = user.savedAddresses.id(req.params.id);
    if (!addr) {
      return res.status(404).json({ message: 'Saved address not found' });
    }

    const { label, street, city, state, pincode, phone, secondaryPhone, gstNumber, isDefault } = req.body;

    if (label !== undefined) addr.label = String(label || 'Home').trim().slice(0, 40);
    if (street !== undefined) addr.street = String(street).trim().slice(0, 200);
    if (city !== undefined) addr.city = String(city).trim().slice(0, 80);
    if (state !== undefined) addr.state = String(state).trim().slice(0, 80);
    if (pincode !== undefined) {
      const pinNorm = normalizePincode(pincode);
      if (!pinNorm.valid) return res.status(400).json({ message: pinNorm.error });
      addr.pincode = pinNorm.pincode;
    }
    if (phone !== undefined) {
      const p = String(phone || '').trim();
      if (!p) addr.phone = '';
      else {
        const pNorm = normalizePhone(p);
        if (!pNorm.valid) return res.status(400).json({ message: pNorm.error });
        addr.phone = pNorm.phone10;
      }
    }
    if (secondaryPhone !== undefined) {
      const sp = String(secondaryPhone || '').trim();
      if (!sp) addr.secondaryPhone = '';
      else {
        const spNorm = normalizePhone(sp);
        if (!spNorm.valid) return res.status(400).json({ message: spNorm.error });
        addr.secondaryPhone = spNorm.phone10;
      }
    }
    if (gstNumber !== undefined) {
      addr.gstNumber = String(gstNumber || '').trim().toUpperCase().slice(0, 20);
      if (!user.gstNumber && addr.gstNumber) {
        user.gstNumber = addr.gstNumber;
      }
    }

    if (isDefault) {
      user.savedAddresses.forEach((a) => {
        a.isDefault = a._id.toString() === req.params.id;
      });
    }

    await user.save();
    res.json(user.savedAddresses);
  } catch (error) {
    next(error);
  }
};

// @desc    Delete saved address
// @route   DELETE /api/auth/address/:id
exports.deleteAddress = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const wasDefault = user.savedAddresses.some(
      (addr) => addr._id.toString() === req.params.id && addr.isDefault
    );

    user.savedAddresses = user.savedAddresses.filter(
      (addr) => addr._id.toString() !== req.params.id
    );

    // If the deleted address was the default and addresses still remain, make the first one default
    if (wasDefault && user.savedAddresses.length > 0) {
      user.savedAddresses[0].isDefault = true;
    }

    await user.save();
    res.json(user.savedAddresses);
  } catch (error) {
    next(error);
  }
};

// @desc    Google OAuth login/register (Strict fail-closed cryptographic verification)
// @route   POST /api/auth/google
exports.googleAuth = async (req, res, next) => {
  try {
    const { credential, accessToken } = req.body;
    if (!credential && !accessToken) {
      return res.status(400).json({ message: 'Google credential token or access token is required' });
    }

    const expectedClientId = (process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '').trim();
    if (!expectedClientId || expectedClientId.includes('your_') || expectedClientId.endsWith('-demo.apps.googleusercontent.com')) {
      return res.status(503).json({ message: 'Google Sign-In is not configured on the server.' });
    }

    let payload = null;

    if (credential) {
      // Cryptographically verify ID token with Google's OAuth2 tokeninfo service (with timeout)
      try {
        const response = await fetch(
          `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
          { signal: AbortSignal.timeout(5000) }
        );
        if (response.ok) {
          payload = await response.json();
        } else {
          return res.status(401).json({ message: 'Invalid or expired Google authentication token' });
        }
      } catch (err) {
        console.error('Google token verification network error:', err.message);
        return res.status(502).json({ message: 'Unable to verify Google credential with authentication servers. Please try again.' });
      }

      // Ensure email is verified by Google
      if (!payload || (payload.email_verified !== 'true' && payload.email_verified !== true)) {
        return res.status(400).json({ message: 'Google account email is not verified' });
      }

      // Fail closed: require explicit aud match against our Google Client ID
      if (!payload.aud || payload.aud !== expectedClientId) {
        return res.status(401).json({ message: 'Google token audience mismatch' });
      }
    } else if (accessToken) {
      // Fail closed: ALWAYS verify accessToken audience/azp against GOOGLE_CLIENT_ID, then fetch userinfo
      try {
        const tokenInfoRes = await fetch(
          `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
          { signal: AbortSignal.timeout(5000) }
        );
        if (!tokenInfoRes.ok) {
          return res.status(401).json({ message: 'Invalid or expired Google access token' });
        }
        const tokenInfo = await tokenInfoRes.json();
        if (tokenInfo.aud !== expectedClientId && tokenInfo.azp !== expectedClientId) {
          return res.status(401).json({ message: 'Google token audience mismatch' });
        }

        const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(5000)
        });
        if (response.ok) {
          payload = await response.json();
        } else {
          return res.status(401).json({ message: 'Invalid or expired Google access token' });
        }
      } catch (err) {
        console.error('Google userinfo verification error:', err.message);
        return res.status(502).json({ message: 'Unable to verify Google profile. Please try again.' });
      }

      if (!payload || !payload.email || (payload.email_verified !== true && payload.email_verified !== 'true')) {
        return res.status(400).json({ message: 'Google account email is not verified' });
      }
    }

    if (!payload || !payload.email) {
      return res.status(401).json({ message: 'Google authentication failed: unverified token' });
    }

    const { email, name, picture, sub: googleId } = payload;
    const cleanEmail = email.toLowerCase().trim();

    let user = await User.findOne({ email: cleanEmail });
    if (user) {
      if (user.role === 'admin') {
        return res.status(403).json({
          message: 'Admin accounts must sign in using the dedicated Administrator credentials.'
        });
      }

      if (!user.googleId && googleId) user.googleId = googleId;
      if (!user.avatar && picture) user.avatar = picture;
      user.isVerified = true;
      await user.save();
    } else {
      user = await User.create({
        name: name || cleanEmail.split('@')[0],
        email: cleanEmail,
        googleId,
        avatar: picture || '',
        authProvider: 'google',
        role: 'user',
        isVerified: true
      });
    }

    return sendAuthResponse(user, 200, res);
  } catch (error) {
    next(error);
  }
};

// @desc    Request a 6-digit email verification token (manual login or registration)
// @route   POST /api/auth/request-token
exports.requestVerificationToken = async (req, res, next) => {
  try {
    const emailNorm = normalizeEmail(req.body?.email);
    if (!emailNorm.valid) {
      return res.status(400).json({ message: emailNorm.error });
    }

    const cleanEmail = emailNorm.email;
    const existingUser = await User.findOne({ email: cleanEmail });

    const challenge = await issueOtpChallenge({
      email: cleanEmail,
      typesToClear: ['login', 'signup', 'register'],
      type: existingUser ? 'login' : 'signup',
      scope: 'login-otp'
    });

    if (challenge.cooldownBlocked) {
      res.set('Retry-After', String(challenge.retryAfterSeconds));
      return res.status(429).json({
        message: `Please wait ${challenge.retryAfterSeconds} seconds before requesting another code.`,
        retryAfterSeconds: challenge.retryAfterSeconds
      });
    }

    try {
      await sendVerificationTokenEmail({
        to: cleanEmail,
        token: challenge.rawOtp,
        name: existingUser?.name || cleanEmail.split('@')[0]
      });
      res.json({
        success: true,
        message: `If ${cleanEmail} is valid, a 6-digit verification code has been sent.`
      });
    } catch (mailError) {
      console.error('Mail dispatch error in requestVerificationToken:', mailError.message);
      res.json({
        success: true,
        message: `If ${cleanEmail} is valid, a 6-digit verification code has been generated.`,
        mailWarning: true
      });
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Verify 6-digit token and login/register
// @route   POST /api/auth/verify-token
exports.verifyTokenAndLogin = async (req, res, next) => {
  try {
    const { email, token, name } = req.body;
    const emailNorm = normalizeEmail(email);
    if (!emailNorm.valid || !token) {
      return res.status(400).json({ message: 'Valid email and verification code are required' });
    }

    const cleanEmail = emailNorm.email;
    const verification = await verifyOtpChallenge({
      email: cleanEmail,
      types: ['login', 'signup', 'register'],
      submittedOtp: token,
      scope: 'login-otp'
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ message: verification.message });
    }

    let user = await User.findOne({ email: cleanEmail });
    if (!user) {
      user = await User.create({
        name: name ? String(name).trim().slice(0, 100) : cleanEmail.split('@')[0],
        email: cleanEmail,
        authProvider: 'token',
        role: 'user',
        isVerified: true
      });
    } else {
      user.isVerified = true;
      await user.save();
    }

    return sendAuthResponse(user, 200, res, {
      message: 'Authentication successful'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify email verification token (via link or 6-digit code)
// @route   POST /api/auth/verify-email-token
exports.verifyEmailToken = async (req, res, next) => {
  try {
    const { email, token } = req.body;
    const emailNorm = normalizeEmail(email);
    if (!emailNorm.valid || !token) {
      return res.status(400).json({ message: 'Email and verification code are required' });
    }

    const cleanEmail = emailNorm.email;
    const verification = await verifyOtpChallenge({
      email: cleanEmail,
      types: ['verify-email', 'register'],
      submittedOtp: token,
      scope: 'verify-email'
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ message: verification.message });
    }

    const user = await User.findOne({ email: cleanEmail });
    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired verification request.' });
    }

    user.isVerified = true;
    await user.save();

    return sendAuthResponse(user, 200, res, {
      success: true,
      message: 'Account verified successfully!'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Resend registration email verification token
// @route   POST /api/auth/resend-verification
exports.resendVerification = async (req, res, next) => {
  try {
    const emailNorm = normalizeEmail(req.body?.email);
    if (!emailNorm.valid) {
      return res.status(400).json({ message: emailNorm.error });
    }
    const cleanEmail = emailNorm.email;
    const cooldownMs = securityConfig.otp.resendCooldownSeconds * 1000;
    const cooldownState = checkNonEnumCooldown('verify-email', cleanEmail, cooldownMs);
    if (cooldownState.blocked) {
      res.set('Retry-After', String(cooldownState.retryAfterSeconds));
      return res.status(429).json({
        message: `Please wait ${cooldownState.retryAfterSeconds} seconds before requesting another verification code.`,
        retryAfterSeconds: cooldownState.retryAfterSeconds
      });
    }
    recordNonEnumCooldown('verify-email', cleanEmail, cooldownMs);

    const user = await User.findOne({ email: cleanEmail });

    // Non-enumerating response if account does not exist or is already verified
    if (!user || user.isVerified) {
      return res.json({
        success: true,
        message: 'If this email has an unverified account, a fresh verification code has been dispatched.'
      });
    }

    const challenge = await issueOtpChallenge({
      email: cleanEmail,
      typesToClear: ['verify-email', 'signup', 'register'],
      type: 'verify-email',
      scope: 'verify-email'
    });

    if (challenge.cooldownBlocked) {
      res.set('Retry-After', String(challenge.retryAfterSeconds));
      return res.status(429).json({
        message: `Please wait ${challenge.retryAfterSeconds} seconds before requesting another verification code.`,
        retryAfterSeconds: challenge.retryAfterSeconds
      });
    }

    const token = challenge.rawOtp;
    const clientUrl = process.env.CLIENT_URL || 'https://friends-collection.vercel.app';
    const safeRedirect = req.body.redirect && String(req.body.redirect).startsWith('/') && !String(req.body.redirect).startsWith('//')
      ? `&redirect=${encodeURIComponent(req.body.redirect)}`
      : '';
    const verifyUrl = `${clientUrl}/verify-email?token=${token}&email=${encodeURIComponent(cleanEmail)}${safeRedirect}`;

    try {
      await sendAccountVerificationEmail({
        to: cleanEmail,
        token,
        verifyUrl,
        name: user.name
      });
      res.json({
        success: true,
        message: 'If this email has an unverified account, a fresh verification code has been dispatched.'
      });
    } catch (mailError) {
      console.error('Mail dispatch error during resend:', mailError.message);
      res.json({
        success: true,
        message: 'If this email has an unverified account, a fresh verification code has been prepared.',
        mailWarning: true
      });
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Request forgot password OTP
// @route   POST /api/auth/forgot-password-request
exports.forgotPasswordRequest = async (req, res, next) => {
  try {
    const emailNorm = normalizeEmail(req.body?.email);
    if (!emailNorm.valid) {
      return res.status(400).json({ message: emailNorm.error });
    }

    const cleanEmail = emailNorm.email;
    const cooldownMs = securityConfig.otp.resendCooldownSeconds * 1000;
    const cooldownState = checkNonEnumCooldown('forgot-password', cleanEmail, cooldownMs);
    if (cooldownState.blocked) {
      res.set('Retry-After', String(cooldownState.retryAfterSeconds));
      return res.status(429).json({
        message: `Please wait ${cooldownState.retryAfterSeconds} seconds before requesting another reset code.`,
        retryAfterSeconds: cooldownState.retryAfterSeconds
      });
    }
    recordNonEnumCooldown('forgot-password', cleanEmail, cooldownMs);

    const user = await User.findOne({ email: cleanEmail });

    // Enforce generic non-enumerating response even if account does not exist
    if (!user) {
      return res.json({
        success: true,
        message: 'If an account matches this email address, a 6-digit password reset code has been sent.'
      });
    }

    const challenge = await issueOtpChallenge({
      email: cleanEmail,
      typesToClear: ['forgot-password'],
      type: 'forgot-password',
      scope: 'forgot-password'
    });

    if (challenge.cooldownBlocked) {
      res.set('Retry-After', String(challenge.retryAfterSeconds));
      return res.status(429).json({
        message: `Please wait ${challenge.retryAfterSeconds} seconds before requesting another reset code.`,
        retryAfterSeconds: challenge.retryAfterSeconds
      });
    }

    try {
      await sendForgotPasswordOtpEmail({
        to: cleanEmail,
        token: challenge.rawOtp,
        name: user.name
      });
      res.json({
        success: true,
        message: 'If an account matches this email address, a 6-digit password reset code has been sent.'
      });
    } catch (mailError) {
      console.error('Mail dispatch error during forgot password:', mailError.message);
      res.json({
        success: true,
        message: 'If an account matches this email address, a 6-digit password reset code has been prepared.',
        mailWarning: true
      });
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Verify forgot password OTP and set new password, automatically logging in
// @route   POST /api/auth/forgot-password-verify
exports.forgotPasswordVerify = async (req, res, next) => {
  try {
    const { email, token, newPassword } = req.body;
    const emailNorm = normalizeEmail(email);
    if (!emailNorm.valid || !token || !newPassword) {
      return res.status(400).json({ message: 'Email, OTP code, and new password are required' });
    }

    if (
      typeof newPassword !== 'string' ||
      newPassword.length < securityConfig.auth.minPasswordLength ||
      newPassword.length > securityConfig.auth.maxPasswordLength
    ) {
      return res.status(400).json({
        message: `Password must be between ${securityConfig.auth.minPasswordLength} and ${securityConfig.auth.maxPasswordLength} characters.`
      });
    }

    const cleanEmail = emailNorm.email;
    const verification = await verifyOtpChallenge({
      email: cleanEmail,
      types: ['forgot-password'],
      submittedOtp: token,
      scope: 'forgot-password'
    });

    if (!verification.ok) {
      return res.status(verification.status).json({ message: verification.message });
    }

    const user = await User.findOne({ email: cleanEmail }).select('+failedLoginAttempts +lockUntil');
    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired password reset request.' });
    }

    // Update password, invalidate all existing sessions & clear lockouts + remaining reset tokens
    user.password = newPassword;
    user.isVerified = true;
    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.passwordChangedAt = new Date();
    await user.save();

    await VerificationToken.deleteMany({ email: cleanEmail });

    await logAudit({
      req,
      actorId: user._id,
      actorRole: user.role,
      action: 'PASSWORD_RESET_SUCCESS',
      targetType: 'user',
      targetId: user._id
    });

    return sendAuthResponse(user, 200, res, {
      success: true,
      message: 'Password reset successfully! You are now logged in.'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Request email and/or phone change (initiates dual OTP verification for email changes)
// @route   POST /api/auth/request-email-change
// @access  Private
exports.requestEmailChange = async (req, res, next) => {
  try {
    const { newEmail, newPhone } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (!newEmail || !/\S+@\S+\.\S+/.test(newEmail)) {
      return res.status(400).json({ message: 'Please provide a valid new email address.' });
    }

    const currentEmail = (user.email || '').toLowerCase().trim();
    const cleanNewEmail = newEmail.toLowerCase().trim();

    if (cleanNewEmail === currentEmail) {
      return res.status(400).json({
        message: 'The new email address cannot be identical to your current email address.'
      });
    }

    // Check if new email is already in use by another user
    const existingUser = await User.findOne({
      email: cleanNewEmail,
      _id: { $ne: user._id }
    });
    if (existingUser) {
      return res.status(400).json({
        message: 'This email address is already in use by another account.'
      });
    }

    // Format phone if provided
    let cleanPhone = user.phone || '';
    if (newPhone !== undefined && newPhone !== null && newPhone.toString().trim() !== '') {
      cleanPhone = newPhone.toString().trim().replace(/[^0-9]/g, '');
      if (cleanPhone.length > 10) cleanPhone = cleanPhone.slice(-10);
      if (cleanPhone.length !== 10) {
        return res.status(400).json({ message: 'Please provide a valid 10-digit mobile number.' });
      }
    }

    // Generate two distinct 6-digit OTPs
    const oldEmailOtp = generateSecureOtp();
    let newEmailOtp = generateSecureOtp();
    while (newEmailOtp === oldEmailOtp) {
      newEmailOtp = generateSecureOtp();
    }

    const cooldownMs = securityConfig.otp.resendCooldownSeconds * 1000;
    const recentPending = await VerificationToken.findOne({
      type: 'change-email',
      'metadata.userId': user._id.toString(),
      used: false,
      expiresAt: { $gt: new Date() }
    }).sort({ createdAt: -1 });

    if (recentPending && recentPending.lastSentAt) {
      const elapsed = Date.now() - new Date(recentPending.lastSentAt).getTime();
      if (elapsed < cooldownMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          message: `Please wait ${retryAfterSeconds} seconds before requesting new verification codes.`,
          retryAfterSeconds
        });
      }
    }

    const expiresAt = new Date(Date.now() + securityConfig.otp.ttlMinutes * 60 * 1000);

    // Remove any previous pending change-email tokens for this user
    await VerificationToken.deleteMany({
      type: 'change-email',
      'metadata.userId': user._id.toString()
    });

    // Store HMAC-SHA256 hashes of both OTPs (never raw plaintext OTPs)
    await VerificationToken.create({
      email: currentEmail,
      token: hashOtp(oldEmailOtp, 'change-email-old'),
      type: 'change-email',
      maxAttempts: securityConfig.otp.maxVerifyAttempts,
      lastSentAt: new Date(),
      metadata: {
        userId: user._id.toString(),
        newEmail: cleanNewEmail,
        newPhone: cleanPhone,
        oldEmailOtpHash: hashOtp(oldEmailOtp, 'change-email-old'),
        newEmailOtpHash: hashOtp(newEmailOtp, 'change-email-new')
      },
      expiresAt
    });

    // Concurrently dispatch both emails
    try {
      await Promise.all([
        sendOldEmailChangeOtp({
          to: currentEmail,
          token: oldEmailOtp,
          newEmail: cleanNewEmail,
          name: user.name
        }),
        sendNewEmailChangeOtp({
          to: cleanNewEmail,
          token: newEmailOtp,
          currentEmail: currentEmail,
          name: user.name
        })
      ]);
    } catch (mailError) {
      console.error('Mail dispatch error during email change request:', mailError.message);
      return res.status(502).json({
        error: 'MAIL_DELIVERY_FAILED',
        isMailError: true,
        isOtpError: true,
        email: cleanNewEmail,
        retryAfter: 30,
        message: `Could not send verification codes to ${currentEmail} and ${cleanNewEmail} due to a temporary dispatch server delay. Please try again in 30 seconds or connect with our team on WhatsApp.`
      });
    }

    res.json({
      success: true,
      message: `Verification codes have been dispatched to both ${currentEmail} and ${cleanNewEmail}.`,
      currentEmail,
      newEmail: cleanNewEmail,
      newPhone: cleanPhone
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify dual OTPs and commit email/phone changes
// @route   POST /api/auth/verify-email-change
// @access  Private
exports.verifyEmailChange = async (req, res, next) => {
  try {
    const { oldOtp, newOtp } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: 'User account not found' });
    }

    const fallbackMaxAttempts = securityConfig.otp.maxVerifyAttempts;
    const now = new Date();
    const record = await VerificationToken.findOne({
      type: 'change-email',
      'metadata.userId': user._id.toString(),
      used: false,
      expiresAt: { $gt: now }
    });

    if (!record) {
      return res.status(400).json({
        message: 'No pending email change request found or the verification codes have expired. Please start over.'
      });
    }

    const cleanOldOtp = (oldOtp || '').toString().trim();
    const cleanNewOtp = (newOtp || '').toString().trim();

    if (!cleanOldOtp || !cleanNewOtp) {
      return res.status(400).json({
        message: 'Both current email and new email verification codes are required.'
      });
    }

    const allowedAttempts = record.maxAttempts || fallbackMaxAttempts;
    // Atomically increment attempt counter before hash verification (prevents concurrent brute-force race)
    const claimed = await VerificationToken.findOneAndUpdate(
      {
        _id: record._id,
        used: false,
        expiresAt: { $gt: now },
        attempts: { $lt: allowedAttempts }
      },
      { $inc: { attempts: 1 } },
      { new: true }
    );

    if (!claimed) {
      await VerificationToken.updateOne({ _id: record._id, attempts: { $gte: allowedAttempts } }, { $set: { used: true } });
      return res.status(400).json({
        message: 'Too many incorrect attempts or request expired. Please start over.'
      });
    }

    const expectedOld = (claimed.metadata?.oldEmailOtpHash || claimed.metadata?.oldEmailOtp || claimed.token || '').toString();
    const expectedNew = (claimed.metadata?.newEmailOtpHash || claimed.metadata?.newEmailOtp || '').toString();

    const isOldCorrect = verifyOtpHash(cleanOldOtp, expectedOld, 'change-email-old');
    const isNewCorrect = verifyOtpHash(cleanNewOtp, expectedNew, 'change-email-new');

    if (!isOldCorrect || !isNewCorrect) {
      if (claimed.attempts >= allowedAttempts) {
        await VerificationToken.updateOne({ _id: claimed._id }, { $set: { used: true } });
        return res.status(400).json({
          message: 'Too many incorrect attempts. This email change request has been invalidated for security. Please start over.'
        });
      }

      const remaining = allowedAttempts - claimed.attempts;
      let failMessage = 'Verification failed: ';
      if (!isOldCorrect && !isNewCorrect) {
        failMessage += `Both OTP codes are incorrect. (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`;
      } else if (!isOldCorrect) {
        failMessage += `The OTP code sent to your current email is incorrect. (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`;
      } else {
        failMessage += `The OTP code sent to your new email is incorrect. (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`;
      }
      return res.status(400).json({ message: failMessage });
    }

    // Double check conflict before consuming token
    const targetEmail = claimed.metadata.newEmail;
    const collision = await User.findOne({
      email: targetEmail,
      _id: { $ne: user._id }
    });
    if (collision) {
      return res.status(400).json({
        message: 'This email address is already in use by another account.'
      });
    }

    // Atomically mark used to block duplicate concurrent submissions
    const consumed = await VerificationToken.findOneAndUpdate(
      { _id: claimed._id, used: false },
      { $set: { used: true } },
      { new: true }
    );
    if (!consumed) {
      return res.status(400).json({ message: 'Email change verification was already consumed.' });
    }

    // Commit changes to User
    user.email = targetEmail;
    if (consumed.metadata?.newPhone !== undefined && consumed.metadata?.newPhone !== null) {
      user.phone = consumed.metadata.newPhone;
    }
    await user.save();

    // Clean up any remaining change-email tokens for this user
    await VerificationToken.deleteMany({
      type: 'change-email',
      'metadata.userId': user._id.toString()
    });

    return sendAuthResponse(user, 200, res, {
      success: true,
      message: 'Email address and contact details updated successfully!'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Cancel a pending email change and purge tokens
// @route   POST /api/auth/cancel-email-change
// @access  Private
exports.cancelEmailChange = async (req, res, next) => {
  try {
    await VerificationToken.deleteMany({
      type: 'change-email',
      'metadata.userId': req.user._id.toString()
    });
    res.json({ success: true, message: 'Email change request cancelled. No changes were made.' });
  } catch (error) {
    next(error);
  }
};

// @desc    Logout user (clears auth cookie)
// @route   POST /api/auth/logout
// @access  Public / Authenticated
exports.logout = async (req, res) => {
  res.clearCookie('token', getClearCookieOptions());
  return res.json({ success: true, message: 'Logged out successfully' });
};

// @desc    Logout from all devices (increments tokenVersion and clears cookie)
// @route   POST /api/auth/logout-all
// @access  Private
exports.logoutAll = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    res.clearCookie('token', getClearCookieOptions());
    return res.json({
      success: true,
      message: 'Logged out from all devices successfully. All existing tokens have been revoked.'
    });
  } catch (error) {
    next(error);
  }
};


