const express = require('express');
const router = express.Router();
const {
  getBanners,
  adminGetBanners,
  createBanner,
  updateBanner,
  reorderBanners,
  toggleBanner,
  deleteBanner
} = require('../controllers/bannerController');
const { auth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const { productListLimiter, uploadLimiter, adminLimiter } = require('../middleware/rateLimiter');
const { cacheMiddleware, invalidateCache } = require('../utils/cache');

// Auto-invalidation middleware when admin mutates banners
const flushBannerCache = (req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      invalidateCache('/api/banners');
      invalidateCache('/api/products/homepage-bundle');
    }
  });
  next();
};

// Public
router.get('/', productListLimiter, cacheMiddleware(300), getBanners);

// Admin
router.get('/admin/all', auth, admin, adminLimiter, adminGetBanners);
router.put('/admin/reorder', auth, admin, adminLimiter, flushBannerCache, reorderBanners);
router.patch('/admin/:id/toggle', auth, admin, adminLimiter, flushBannerCache, toggleBanner);
router.post('/admin', auth, admin, adminLimiter, uploadLimiter, flushBannerCache, upload.single('image'), validateUploadedImages, createBanner);
router.put('/admin/:id', auth, admin, adminLimiter, uploadLimiter, flushBannerCache, upload.single('image'), validateUploadedImages, updateBanner);
router.delete('/admin/:id', auth, admin, adminLimiter, flushBannerCache, deleteBanner);

module.exports = router;
