const Settings = require('../models/Settings');
const securityConfig = require('../config/securityConfig');
const { hashOtp, verifyOtpHash, maskEmail } = require('../utils/securityHelpers');
const { logAudit } = require('../utils/auditLogger');

const ALLOWED_SETTINGS_KEYS = new Set([
  'heroSection',
  'heroBadge',
  'heroTitle',
  'heroDescription',
  'heroCtaText',
  'heroCtaLink',
  'storeVisitText',
  'heroCarouselEnabled',
  'heroCarouselType',
  'heroCarouselTransition',
  'heroCarouselInterval',
  'homepageCuration',
  'invoiceSettings',
  'announcementBar',
  'siteAnnouncement',
  'shippingCharge',
  'freeShippingThreshold',
  'shippingFee',
  'contactInfo',
  'themeConfig',
  'hiddenDepartments',
  'codEnabled',
  'codMaxAmount',
  'codMaxActiveOrders',
  'codAlwaysRequireGuestOtp',
  'codBlockedPincodes'
]);

// @desc    Get public settings
// @route   GET /api/settings
exports.getSettings = async (req, res, next) => {
  try {
    const settings = await Settings.find().lean();
    const settingsObj = {};
    settings.forEach(s => { settingsObj[s.key] = s.value; });

    // Always expose flat shippingFee and freeShippingThreshold for easy consumption across client & server
    if (settingsObj.shippingCharge) {
      if (settingsObj.shippingCharge.amount !== undefined) {
        settingsObj.shippingFee = Number(settingsObj.shippingCharge.amount);
      }
      if (settingsObj.shippingCharge.freeAbove !== undefined) {
        settingsObj.freeShippingThreshold = Number(settingsObj.shippingCharge.freeAbove);
      }
    } else {
      settingsObj.shippingFee = 79;
      settingsObj.freeShippingThreshold = 999;
    }

    // Always expose storeEmail & supportEmail for contact and help desk
    const supportEmail = process.env.SUPPORT_EMAIL || settingsObj.contactInfo?.email || settingsObj.invoiceSettings?.email || 'friends.collection.support@gmail.com';
    settingsObj.storeEmail = supportEmail;
    settingsObj.supportEmail = supportEmail;

    res.json(settingsObj);
  } catch (error) {
    next(error);
  }
};

// @desc    Update setting (admin)
// @route   PUT /api/settings/admin/:key
exports.updateSetting = async (req, res, next) => {
  try {
    const key = String(req.params.key || '').trim();
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      return res.status(400).json({ message: `Unsupported setting key: ${key}` });
    }
    const { value } = req.body;
    const Banner = require('../models/Banner');

    await logAudit({
      req,
      action: 'ADMIN_UPDATE_SETTING',
      targetType: 'settings',
      targetId: key
    });

    // Support combined hero batch update
    if (req.params.key === 'heroSection' && typeof value === 'object') {
      const { heroBadge, heroTitle, heroDescription, storeVisitText, heroCtaText, heroCtaLink } = value;
      if (heroBadge !== undefined) {
        await Settings.findOneAndUpdate({ key: 'heroBadge' }, { value: heroBadge }, { upsert: true });
      }
      if (heroTitle !== undefined) {
        await Settings.findOneAndUpdate({ key: 'heroTitle' }, { value: heroTitle }, { upsert: true });
        await Banner.updateMany({ priority: 1 }, { title: heroTitle });
      }
      if (heroDescription !== undefined) {
        await Settings.findOneAndUpdate({ key: 'heroDescription' }, { value: heroDescription }, { upsert: true });
        await Banner.updateMany({ priority: 1 }, { subtitle: heroDescription });
      }
      if (heroCtaText !== undefined) {
        await Settings.findOneAndUpdate({ key: 'heroCtaText' }, { value: heroCtaText }, { upsert: true });
        await Banner.updateMany({ priority: 1 }, { ctaText: heroCtaText });
      }
      if (heroCtaLink !== undefined) {
        await Settings.findOneAndUpdate({ key: 'heroCtaLink' }, { value: heroCtaLink }, { upsert: true });
        await Banner.updateMany({ priority: 1 }, { ctaLink: heroCtaLink });
      }
      if (storeVisitText !== undefined) {
        await Settings.findOneAndUpdate({ key: 'storeVisitText' }, { value: storeVisitText }, { upsert: true });
      }
      return res.json({ message: 'Hero section updated successfully' });
    }

    // Support shippingCharge update and keep freeShippingThreshold / shippingFee in sync
    if (req.params.key === 'shippingCharge' && typeof value === 'object' && value !== null) {
      const sanitized = {
        amount: Number(value.amount) >= 0 ? Number(value.amount) : 79,
        freeAbove: Number(value.freeAbove) >= 0 ? Number(value.freeAbove) : 999
      };
      const setting = await Settings.findOneAndUpdate(
        { key: 'shippingCharge' },
        { value: sanitized },
        { upsert: true, new: true }
      );
      await Settings.findOneAndUpdate(
        { key: 'freeShippingThreshold' },
        { value: sanitized.freeAbove },
        { upsert: true }
      );
      await Settings.findOneAndUpdate(
        { key: 'shippingFee' },
        { value: sanitized.amount },
        { upsert: true }
      );
      return res.json(setting);
    }

    if (req.params.key === 'freeShippingThreshold') {
      const numVal = Number(value) >= 0 ? Number(value) : 999;
      const existing = await Settings.findOne({ key: 'shippingCharge' }).lean();
      const currentAmount = existing?.value?.amount !== undefined ? existing.value.amount : 79;
      await Settings.findOneAndUpdate(
        { key: 'shippingCharge' },
        { value: { amount: currentAmount, freeAbove: numVal } },
        { upsert: true }
      );
    }

    if (req.params.key === 'shippingFee') {
      const numVal = Number(value) >= 0 ? Number(value) : 79;
      const existing = await Settings.findOne({ key: 'shippingCharge' }).lean();
      const currentFreeAbove = existing?.value?.freeAbove !== undefined ? existing.value.freeAbove : 999;
      await Settings.findOneAndUpdate(
        { key: 'shippingCharge' },
        { value: { amount: numVal, freeAbove: currentFreeAbove } },
        { upsert: true }
      );
    }

    let safeValue = value;
    // Security guard: NEVER allow PUT /invoiceSettings to bypass the Email OTP gate for signatureImage
    if (req.params.key === 'invoiceSettings' && value && typeof value === 'object') {
      const existingInv = await Settings.findOne({ key: 'invoiceSettings' }).lean();
      safeValue = {
        ...value,
        signatureImage: existingInv?.value?.signatureImage || '',
        ...(existingInv?.value?.signatureUpdatedAt ? { signatureUpdatedAt: existingInv.value.signatureUpdatedAt } : {})
      };
    }

    const setting = await Settings.findOneAndUpdate(
      { key: req.params.key },
      { value: safeValue },
      { upsert: true, new: true }
    );

    // Sync Banner subtitle if heroDescription is updated directly
    if (req.params.key === 'heroDescription' && typeof value === 'string') {
      await Banner.updateMany({ priority: 1 }, { subtitle: value.trim() });
    }
    // Sync Banner title if heroTitle is updated directly
    if (req.params.key === 'heroTitle' && typeof value === 'string') {
      await Banner.updateMany({ priority: 1 }, { title: value.trim() });
    }

    // Sync categories & products if hiddenDepartments is updated directly
    if (req.params.key === 'hiddenDepartments' && Array.isArray(value)) {
      const Category = require('../models/Category');
      const Product = require('../models/Product');
      const hiddenList = value.map((x) => String(x).toLowerCase().trim());
      const allDepts = ['women', 'men', 'kids'];

      for (const dept of allDepts) {
        const isHidden = hiddenList.includes(dept);
        const newIsActive = !isHidden;

        const baseCatFilter =
          dept === 'women'
            ? { $or: [{ gender: 'women' }, { gender: null }, { gender: { $exists: false } }] }
            : { gender: dept };

        const directCats = await Category.find(baseCatFilter).select('_id').lean();
        const allCatIds = new Set(directCats.map((c) => c._id.toString()));

        let currentLevelIds = Array.from(allCatIds);
        while (currentLevelIds.length > 0) {
          const childCats = await Category.find({ parent: { $in: currentLevelIds } }).select('_id').lean();
          const nextLevelIds = childCats
            .map((c) => c._id.toString())
            .filter((id) => !allCatIds.has(id));
          nextLevelIds.forEach((id) => allCatIds.add(id));
          currentLevelIds = nextLevelIds;
        }

        const catIdArray = Array.from(allCatIds);
        await Category.updateMany(
          { $or: [baseCatFilter, ...(catIdArray.length > 0 ? [{ _id: { $in: catIdArray } }] : [])] },
          { isActive: newIsActive }
        );

        await Product.updateMany(
          {
            $or: [
              { gender: dept },
              ...(catIdArray.length > 0 ? [{ category: { $in: catIdArray } }] : []),
              ...(catIdArray.length > 0 ? [{ subcategory: { $in: catIdArray } }] : [])
            ]
          },
          { isActive: newIsActive }
        );
      }
    }

    res.json(setting);
  } catch (error) {
    next(error);
  }
};

// @desc    Get all settings (admin)
// @route   GET /api/settings/admin/all
exports.adminGetSettings = async (req, res, next) => {
  try {
    const settings = await Settings.find().lean();
    const settingsObj = {};
    settings.forEach(s => { settingsObj[s.key] = s.value; });

    if (settingsObj.shippingCharge) {
      if (settingsObj.shippingCharge.amount !== undefined) {
        settingsObj.shippingFee = Number(settingsObj.shippingCharge.amount);
      }
      if (settingsObj.shippingCharge.freeAbove !== undefined) {
        settingsObj.freeShippingThreshold = Number(settingsObj.shippingCharge.freeAbove);
      }
    } else {
      settingsObj.shippingFee = 79;
      settingsObj.freeShippingThreshold = 999;
    }

    // Always expose storeEmail & supportEmail for contact and help desk
    const supportEmail = process.env.SUPPORT_EMAIL || settingsObj.contactInfo?.email || settingsObj.invoiceSettings?.email || 'friends.collection.support@gmail.com';
    settingsObj.storeEmail = supportEmail;
    settingsObj.supportEmail = supportEmail;

    res.json(settingsObj);
  } catch (error) {
    next(error);
  }
};

// maskEmail imported from ../utils/securityHelpers

// @desc    Send OTP to admin email for authorized signature modification
// @route   POST /api/settings/admin/signature-otp
exports.requestSignatureOtp = async (req, res, next) => {
  try {
    const VerificationToken = require('../models/VerificationToken');
    const { sendSignatureChangeOtpEmail } = require('../utils/emailService');

    const adminEmail = (req.user?.email || process.env.ADMIN_EMAIL || 'friends.collection06@gmail.com').trim().toLowerCase();
    const adminName = req.user?.name || 'Administrator';

    const cooldownMs = securityConfig.otp.resendCooldownSeconds * 1000;
    const recent = await VerificationToken.findOne({
      email: adminEmail,
      type: 'signature-change',
      used: false,
      expiresAt: { $gt: new Date() }
    }).sort({ createdAt: -1 });
    if (recent && recent.lastSentAt) {
      const elapsed = Date.now() - new Date(recent.lastSentAt).getTime();
      if (elapsed < cooldownMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          message: `Please wait ${retryAfterSeconds} seconds before requesting another signature OTP.`
        });
      }
    }

    // Generate 6-digit OTP using cryptographically secure PRNG and store HMAC hash
    const crypto = require('crypto');
    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + securityConfig.otp.ttlMinutes * 60 * 1000);

    // Delete any previous active signature-change tokens
    await VerificationToken.deleteMany({ email: adminEmail, type: 'signature-change' });

    await VerificationToken.create({
      email: adminEmail,
      token: hashOtp(otp, 'signature-change'),
      type: 'signature-change',
      maxAttempts: securityConfig.otp.maxVerifyAttempts,
      lastSentAt: new Date(),
      expiresAt
    });

    try {
      await sendSignatureChangeOtpEmail({
        to: adminEmail,
        token: otp,
        name: adminName
      });
    } catch (mailError) {
      console.error('Mail dispatch error during signature OTP request:', mailError.message);
      return res.status(502).json({
        isMailError: true,
        message: `Could not send verification OTP to ${adminEmail} due to a mail service issue. Please try again in a few moments.`
      });
    }

    res.json({
      success: true,
      message: `A 6-digit signature authorization code has been sent to ${maskEmail(adminEmail)}.`,
      maskedEmail: maskEmail(adminEmail)
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify OTP and save new signature image (or remove it)
// @route   POST /api/settings/admin/signature-verify
exports.verifyAndSaveSignature = async (req, res, next) => {
  try {
    const VerificationToken = require('../models/VerificationToken');
    const { uploadSignatureImage } = require('../config/cloudinary');
    const { invalidateCache } = require('../utils/cache');

    const adminEmail = (req.user?.email || process.env.ADMIN_EMAIL || 'friends.collection06@gmail.com').trim().toLowerCase();
    const { otp, action } = req.body;

    if (!otp || !otp.trim()) {
      return res.status(400).json({ message: 'Please enter the 6-digit verification OTP sent to your email.' });
    }

    const cleanOtp = otp.trim();
    const now = new Date();

    // Locate active signature-change token
    const tokenRecord = await VerificationToken.findOne({
      email: adminEmail,
      type: 'signature-change',
      used: false,
      expiresAt: { $gt: now }
    }).sort({ createdAt: -1 }).lean();

    if (!tokenRecord) {
      return res.status(400).json({
        message: 'Invalid or expired OTP code. Please request a fresh OTP.'
      });
    }

    const maxAttempts = tokenRecord.maxAttempts || securityConfig.otp.maxVerifyAttempts;
    // Atomically reserve an attempt slot before verifying HMAC hash (prevents concurrent brute-force race)
    const claimed = await VerificationToken.findOneAndUpdate(
      {
        _id: tokenRecord._id,
        used: false,
        expiresAt: { $gt: now },
        attempts: { $lt: maxAttempts }
      },
      { $inc: { attempts: 1 } },
      { new: true }
    );

    if (!claimed) {
      await VerificationToken.updateOne({ _id: tokenRecord._id, attempts: { $gte: maxAttempts } }, { $set: { used: true } });
      return res.status(400).json({
        message: 'Too many incorrect attempts or OTP expired. Please request a new code.'
      });
    }

    const isMatch = verifyOtpHash(cleanOtp, claimed.token, 'signature-change');

    if (!isMatch) {
      if (claimed.attempts >= maxAttempts) {
        await VerificationToken.updateOne({ _id: claimed._id }, { $set: { used: true } });
        return res.status(400).json({
          message: 'Too many incorrect attempts. This signature verification OTP has been invalidated for security. Please request a new code.'
        });
      }
      const remaining = maxAttempts - claimed.attempts;
      return res.status(400).json({
        message: `Invalid OTP code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
      });
    }

    // Atomically mark token used
    const consumed = await VerificationToken.findOneAndUpdate(
      { _id: claimed._id, used: false },
      { $set: { used: true } },
      { new: true }
    );
    if (!consumed) {
      return res.status(400).json({ message: 'Signature OTP has already been consumed. Please request a new code.' });
    }

    let newSignatureUrl = '';

    if (action === 'remove' || req.body.remove === 'true') {
      newSignatureUrl = '';
    } else if (req.file && req.file.buffer) {
      newSignatureUrl = await uploadSignatureImage(req.file.buffer, req.file.originalname);
    } else if (req.body.signatureImage) {
      const { sanitizeHttpUrl } = require('../utils/securityHelpers');
      const rawSig = String(req.body.signatureImage).trim();
      const isSafeDataImg = /^data:image\/(png|jpe?g|webp|gif);base64,[a-z0-9+/=]+$/i.test(rawSig) && rawSig.length < 2 * 1024 * 1024;
      const safeHttpSig = sanitizeHttpUrl(rawSig, { allowRelative: true });
      if (!isSafeDataImg && !safeHttpSig) {
        return res.status(400).json({ message: 'Invalid signature image format.' });
      }
      newSignatureUrl = isSafeDataImg ? rawSig : safeHttpSig;
    } else {
      return res.status(400).json({ message: 'No signature image file or action provided.' });
    }

    // Fetch existing invoice settings and update signatureImage
    const existingDoc = await Settings.findOne({ key: 'invoiceSettings' });
    const currentInvoiceSettings = existingDoc && typeof existingDoc.value === 'object' ? existingDoc.value : {};

    const updatedInvoiceSettings = {
      ...currentInvoiceSettings,
      signatureImage: newSignatureUrl,
      signatureUpdatedAt: new Date().toISOString()
    };

    await Settings.findOneAndUpdate(
      { key: 'invoiceSettings' },
      { value: updatedInvoiceSettings },
      { upsert: true, new: true }
    );

    invalidateCache('/api/settings');
    require('../utils/invoiceGenerator').invalidateInvoiceSettingsCache();

    res.json({
      success: true,
      signatureImage: newSignatureUrl,
      message: action === 'remove'
        ? 'Authorized signature successfully removed from invoices.'
        : 'Authorized signature image verified and updated successfully!'
    });
  } catch (error) {
    next(error);
  }
};
