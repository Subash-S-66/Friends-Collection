const express = require('express');
const router = express.Router();
const {
  getProducts,
  getProduct,
  getSearchSuggestions,
  getFeatured,
  getHomepageBundle,
  getRelated,
  adminGetProducts,
  createProduct,
  updateProduct,
  deleteProduct,
  updateStock,
  toggleProductStatus,
  toggleProductCod
} = require('../controllers/productController');
const { auth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const {
  productSearchLimiter,
  productListLimiter,
  productDetailLimiter,
  uploadLimiter,
  adminLimiter
} = require('../middleware/rateLimiter');
const { cacheMiddleware, invalidateCache } = require('../utils/cache');
const { invalidateSearchIndex } = require('../utils/fuzzySearch');

// Auto-invalidation middleware when admin mutates products
const flushProductCache = (req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      invalidateCache('/api/products');
      invalidateSearchIndex();
    }
  });
  next();
};

// Public routes with fast in-memory caching (<1ms response times)
router.get('/', productListLimiter, cacheMiddleware(60), getProducts);
router.get('/featured/list', productListLimiter, cacheMiddleware(180), getFeatured);
router.get('/homepage-bundle', productListLimiter, cacheMiddleware(180), getHomepageBundle);
router.get('/search/suggestions', productSearchLimiter, cacheMiddleware(10), getSearchSuggestions);
router.get('/:slug', productDetailLimiter, cacheMiddleware(60), getProduct);
router.get('/:slug/related', productDetailLimiter, cacheMiddleware(180), getRelated);

// Admin routes
router.get('/admin/all', auth, admin, adminLimiter, adminGetProducts);
router.post('/admin', auth, admin, adminLimiter, uploadLimiter, flushProductCache, upload.array('images', 10), validateUploadedImages, createProduct);
router.put('/admin/:id', auth, admin, adminLimiter, uploadLimiter, flushProductCache, upload.array('images', 10), validateUploadedImages, updateProduct);
router.patch('/admin/:id/stock', auth, admin, adminLimiter, flushProductCache, updateStock);
router.patch('/admin/:id/toggle', auth, admin, adminLimiter, flushProductCache, toggleProductStatus);
router.patch('/admin/:id/toggle-cod', auth, admin, adminLimiter, flushProductCache, toggleProductCod);
router.delete('/admin/:id', auth, admin, adminLimiter, flushProductCache, deleteProduct);

module.exports = router;
