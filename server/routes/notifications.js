const express = require('express');
const router = express.Router();
const {
  subscribeBackInStock,
  checkSubscription,
  notifySubscribers,
  adminGetSubscriptions
} = require('../controllers/notificationController');
const { auth, optionalAuth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const { cartLimiter, orderTrackLimiter, adminLimiter } = require('../middleware/rateLimiter');

// Customer endpoints
router.post('/subscribe', cartLimiter, optionalAuth, subscribeBackInStock);
router.get('/status', orderTrackLimiter, optionalAuth, checkSubscription);

// Admin endpoints
router.post('/admin/notify/:productId', auth, admin, adminLimiter, notifySubscribers);
router.get('/admin/all', auth, admin, adminLimiter, adminGetSubscriptions);

module.exports = router;
