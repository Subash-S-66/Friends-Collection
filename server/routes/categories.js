const express = require('express');
const router = express.Router();
const {
  getCategories,
  getCategoryTree,
  adminGetCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  toggleCategoryStatus,
  toggleEntireDepartment
} = require('../controllers/categoryController');
const { auth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const { productListLimiter, uploadLimiter, adminLimiter } = require('../middleware/rateLimiter');
const { cacheMiddleware, invalidateCache } = require('../utils/cache');
const { flushCategoryHelperCache } = require('../utils/settingsHelper');
const { invalidateSearchIndex } = require('../utils/fuzzySearch');

// Auto-invalidation middleware when admin mutates categories
const flushCategoryCache = (req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      flushCategoryHelperCache();
      invalidateSearchIndex();
      invalidateCache('/api/categories');
      invalidateCache('/api/categories/tree');
      invalidateCache('/api/products/homepage-bundle');
      invalidateCache('/api/settings');
      invalidateCache('/api/products');
    }
  });
  next();
};

// Public routes with fast in-memory caching
router.get('/', productListLimiter, cacheMiddleware(180), getCategories);
router.get('/tree', productListLimiter, cacheMiddleware(180), getCategoryTree);

// Admin routes
router.get('/admin/all', auth, admin, adminLimiter, adminGetCategories);
router.post('/admin', auth, admin, adminLimiter, uploadLimiter, flushCategoryCache, upload.single('image'), validateUploadedImages, createCategory);
router.put('/admin/:id', auth, admin, adminLimiter, uploadLimiter, flushCategoryCache, upload.single('image'), validateUploadedImages, updateCategory);
router.patch('/admin/:id/toggle', auth, admin, adminLimiter, flushCategoryCache, toggleCategoryStatus);
router.patch('/admin/department/:gender/toggle', auth, admin, adminLimiter, flushCategoryCache, toggleEntireDepartment);
router.delete('/admin/:id', auth, admin, adminLimiter, flushCategoryCache, deleteCategory);

module.exports = router;
