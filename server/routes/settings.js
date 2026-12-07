const express = require('express');
const router = express.Router();
const {
  getSettings,
  updateSetting,
  adminGetSettings,
  requestSignatureOtp,
  verifyAndSaveSignature
} = require('../controllers/settingsController');
const { auth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const { shippingLimiter, otpSendLimiter, otpVerifyLimiter, uploadLimiter, adminLimiter } = require('../middleware/rateLimiter');
const { cacheMiddleware, invalidateCache } = require('../utils/cache');
const { flushCategoryHelperCache } = require('../utils/settingsHelper');
const { invalidateSearchIndex } = require('../utils/fuzzySearch');
const { invalidateInvoiceSettingsCache } = require('../utils/invoiceGenerator');

// Auto-invalidation middleware when admin updates settings
const flushSettingsCache = (req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      flushCategoryHelperCache();
      invalidateSearchIndex();
      invalidateInvoiceSettingsCache();
      invalidateCache('/api/settings');
      invalidateCache('/api/products/homepage-bundle');
      invalidateCache('/api/categories');
      invalidateCache('/api/products');
    }
  });
  next();
};

// Public
router.get('/', shippingLimiter, cacheMiddleware(300), getSettings);

// Admin
router.get('/admin/all', auth, admin, adminLimiter, adminGetSettings);
router.post('/admin/signature-otp', auth, admin, adminLimiter, otpSendLimiter, requestSignatureOtp);
router.post('/admin/signature-verify', auth, admin, adminLimiter, otpVerifyLimiter, uploadLimiter, upload.single('signature'), validateUploadedImages, flushSettingsCache, verifyAndSaveSignature);
router.put('/admin/:key', auth, admin, adminLimiter, flushSettingsCache, updateSetting);

module.exports = router;
