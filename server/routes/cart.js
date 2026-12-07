const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { cartLimiter } = require('../middleware/rateLimiter');
const {
  getCart,
  syncCart,
  updateCart,
  clearCart,
  validateCart
} = require('../controllers/cartController');

// Public live stock validation for cart (both guest and logged-in shoppers)
router.post('/validate', cartLimiter, validateCart);

// Authenticated cloud-synced cart endpoints
router.get('/', auth, cartLimiter, getCart);
router.post('/sync', auth, cartLimiter, syncCart);
router.put('/', auth, cartLimiter, updateCart);
router.delete('/', auth, cartLimiter, clearCart);

module.exports = router;
