const mongoose = require('mongoose');
const NotificationSubscription = require('../models/NotificationSubscription');
const Product = require('../models/Product');
const { normalizeEmail, normalizePhone, escapeRegex } = require('../utils/securityHelpers');
const {
  sendBackInStockSubscriptionEmail,
  sendBackInStockAlertEmail
} = require('../utils/emailService');

// @desc    Subscribe to back in stock notification
// @route   POST /api/notifications/subscribe
exports.subscribeBackInStock = async (req, res, next) => {
  try {
    const { productId, color, size, email: bodyEmail, phone, name } = req.body;
    const emailNorm = normalizeEmail(req.user?.email || bodyEmail);
    const customerName = (name || req.user?.name || '').trim().slice(0, 100);

    if (!productId || !mongoose.isValidObjectId(productId)) {
      return res.status(400).json({ message: 'Valid Product ID is required' });
    }

    if (!emailNorm.valid) {
      return res.status(400).json({ message: 'A valid email address is required to subscribe' });
    }
    const email = emailNorm.email;

    let contactPhone = '';
    const rawPhone = phone || req.user?.phone || '';
    if (String(rawPhone).trim()) {
      const pNorm = normalizePhone(rawPhone);
      if (!pNorm.valid) return res.status(400).json({ message: pNorm.error });
      contactPhone = pNorm.phone10;
    }

    const product = await Product.findById(productId);
    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    const variant = {
      color: String(color || '').trim(),
      size: String(size || '').trim()
    };

    const ciColor = variant.color ? new RegExp(`^${escapeRegex(variant.color)}$`, 'i') : '';
    const ciSize = variant.size ? new RegExp(`^${escapeRegex(variant.size)}$`, 'i') : '';

    // Upsert subscription (case-insensitive on color/size so "s" and "S" never duplicate)
    let subscription = await NotificationSubscription.findOne({
      email,
      product: product._id,
      'variant.color': ciColor,
      'variant.size': ciSize
    });

    if (subscription) {
      if (contactPhone) subscription.phone = contactPhone;
      if (customerName) subscription.name = customerName;
      if (req.user?._id && !subscription.user) subscription.user = req.user._id;

      // If already notified before, reset notification status
      if (subscription.notified) {
        subscription.notified = false;
        subscription.notifiedAt = null;
      }
      await subscription.save();
    } else {
      subscription = await NotificationSubscription.create({
        user: req.user ? req.user._id : null,
        email,
        phone: contactPhone,
        name: customerName,
        product: product._id,
        variant,
        notified: false
      });
    }

    // Send confirmation email via Nodemailer
    sendBackInStockSubscriptionEmail({
      to: email,
      name: customerName,
      phone: contactPhone,
      product,
      variant
    }).catch(err => {
      console.error('Error sending subscription confirmation email:', err.message);
    });

    res.status(200).json({
      success: true,
      message: `You're on the waitlist! We'll email you the moment "${product.title}" returns to stock.`,
      subscription
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Check if current user/email is subscribed
// @route   GET /api/notifications/status
exports.checkSubscription = async (req, res, next) => {
  try {
    const { productId, color, size } = req.query;
    const email = req.user?.email;

    if (!email || !productId) {
      return res.json({ subscribed: false });
    }

    const cleanColor = String(color || '').trim();
    const cleanSize = String(size || '').trim();
    const subscription = await NotificationSubscription.findOne({
      email: email.toLowerCase(),
      product: productId,
      'variant.color': cleanColor ? new RegExp(`^${escapeRegex(cleanColor)}$`, 'i') : '',
      'variant.size': cleanSize ? new RegExp(`^${escapeRegex(cleanSize)}$`, 'i') : '',
      notified: false
    });

    res.json({ subscribed: Boolean(subscription) });
  } catch (error) {
    next(error);
  }
};

// @desc    Unsubscribe / remove variant from back in stock waitlist
// @route   DELETE /api/notifications/unsubscribe
exports.unsubscribeBackInStock = async (req, res, next) => {
  try {
    const src = req.body && Object.keys(req.body).length > 0 ? req.body : req.query;
    const { productId, color, size, email: rawEmail } = src || {};

    if (!productId || !mongoose.isValidObjectId(productId)) {
      return res.status(400).json({ message: 'Valid Product ID is required' });
    }

    const emailNorm = normalizeEmail(req.user?.email || rawEmail);
    if (!emailNorm.valid) {
      return res.status(400).json({ message: 'A valid email address is required' });
    }

    const cleanColor = String(color || '').trim();
    const cleanSize = String(size || '').trim();
    const ciColor = cleanColor ? new RegExp(`^${escapeRegex(cleanColor)}$`, 'i') : '';
    const ciSize = cleanSize ? new RegExp(`^${escapeRegex(cleanSize)}$`, 'i') : '';

    const result = await NotificationSubscription.deleteMany({
      email: emailNorm.email,
      product: productId,
      'variant.color': ciColor,
      'variant.size': ciSize
    });

    res.json({
      success: true,
      removed: (result.deletedCount || 0) > 0,
      message: 'Removed from your waitlist.'
    });
  } catch (error) {
    next(error);
  }
};

// Active restock subscription IDs to prevent concurrent duplicate dispatch for the same waitlist entry
const activeRestockSubIds = new Set();
const normVariantStr = (val) => String(val || '').trim().toLowerCase();

const matchesSubscriptionVariant = (subColor, subSize, targetColor, targetSize) => {
  return (!subColor || subColor === targetColor) &&
         (!subSize || subSize === targetSize);
};

// Helper: Notify eligible pending waitlisted customers for a product or specific restocked variant(s)
exports.notifyWaitlistedCustomers = async (
  productId,
  color = '',
  size = '',
  waitForCompletion = false,
  restockContext = null
) => {
  try {
    const product = await Product.findById(productId);
    if (!product || (product.stock !== undefined && product.stock <= 0)) {
      return { notifiedCount: 0 };
    }

    const allPending = await NotificationSubscription.find({
      product: product._id,
      notified: false
    }).populate('user', 'name email phone');
    if (!allPending || allPending.length === 0) {
      return { notifiedCount: 0 };
    }

    const filterColor = normVariantStr(color);
    const filterSize = normVariantStr(size);
    const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
    const inStockVariants = hasVariants
      ? product.variants.filter((v) => (Number(v.stock) || 0) > 0)
      : [];

    const hasStockForSubscription = (sub) => {
      const subCol = normVariantStr(sub.variant?.color);
      const subSz = normVariantStr(sub.variant?.size);
      if (!hasVariants || (!subCol && !subSz)) {
        return (Number(product.stock) || 0) > 0;
      }
      return inStockVariants.some((v) =>
        matchesSubscriptionVariant(subCol, subSz, normVariantStr(v.color), normVariantStr(v.size))
      );
    };

    const restockedList = Array.isArray(restockContext?.restockedVariants)
      ? restockContext.restockedVariants
      : null;

    const subscriptions = allPending.filter((sub) => {
      if (activeRestockSubIds.has(sub._id.toString())) return false;

      const subCol = normVariantStr(sub.variant?.color);
      const subSz = normVariantStr(sub.variant?.size);

      // If caller filtered explicitly by color/size (e.g. manual targeted notify)
      if ((filterColor && (!subCol || subCol !== filterColor)) ||
          (filterSize && (!subSz || subSz !== filterSize))) {
        return false;
      }

      // Subscription must actually have sellable stock available now
      if (!hasStockForSubscription(sub)) return false;

      // When triggered automatically from an admin stock save/adjust, match strictly what just came back in stock
      if (restockContext) {
        if (!hasVariants || (!subCol && !subSz)) {
          return Boolean(restockContext.becameInStockAtAll);
        }
        return Boolean(
          restockedList &&
            restockedList.some((rv) =>
              matchesSubscriptionVariant(subCol, subSz, normVariantStr(rv.color), normVariantStr(rv.size))
            )
        );
      }

      return true;
    });

    if (subscriptions.length === 0) {
      return { notifiedCount: 0 };
    }

    for (const sub of subscriptions) {
      activeRestockSubIds.add(sub._id.toString());
    }

    // Sequential, throttled worker that sends emails one after another
    const dispatchWorker = async () => {
      let successCount = 0;
      let failedCount = 0;
      console.log(`🚀 [Restock Queue Started] Processing ${subscriptions.length} waitlisted customers for "${product.title}" one by one...`);

      for (let i = 0; i < subscriptions.length; i++) {
        const sub = subscriptions[i];
        const subId = sub._id.toString();
        try {
          // Verify subscription is still pending in DB
          const currentSub = await NotificationSubscription.findById(sub._id);
          if (!currentSub) continue;

          const recipientName = sub.name || sub.user?.name || '';
          const recipientPhone = sub.phone || sub.user?.phone || '';

          const res = await sendBackInStockAlertEmail({
            to: sub.email,
            name: recipientName,
            phone: recipientPhone,
            product,
            variant: sub.variant
          });

          // Permanently clear subscription request from DB immediately so it never re-sends
          await NotificationSubscription.findByIdAndDelete(sub._id).catch(() => {});

          if (res && res.success) {
            successCount++;
            console.log(`✉️ [Restock ${i + 1}/${subscriptions.length}] Alert delivered to ${sub.email}`);
          } else {
            failedCount++;
            console.warn(`⚠️ [Restock ${i + 1}/${subscriptions.length}] Delivery error for ${sub.email}:`, res?.error);
          }
        } catch (subErr) {
          failedCount++;
          console.error(`❌ [Restock Queue] Error delivering to ${sub.email}:`, subErr.message);
          await NotificationSubscription.findByIdAndDelete(sub._id).catch(() => {});
        } finally {
          activeRestockSubIds.delete(subId);
        }

        // Controlled throttle: Pause 800ms between each email to prevent server overload and SMTP rate limits
        if (i < subscriptions.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }

      console.log(`🏁 [Restock Queue Finished] "${product.title}": ${successCount} sent, ${failedCount} failed (${subscriptions.length} total).`);
      return { notifiedCount: successCount, failedCount };
    };

    if (waitForCompletion) {
      return await dispatchWorker();
    } else {
      // Run in the background without blocking the caller/server response
      dispatchWorker().catch((err) => {
        console.error('❌ [Restock Worker Error]:', err);
        for (const sub of subscriptions) {
          activeRestockSubIds.delete(sub._id.toString());
        }
      });
      return { queued: true, notifiedCount: subscriptions.length };
    }
  } catch (error) {
    console.error('❌ [Restock Alert Error] notifyWaitlistedCustomers:', error);
    return { notifiedCount: 0, error: error.message };
  }
};

// @desc    Notify subscribers when an item is restocked (admin)
// @route   POST /api/notifications/admin/notify/:productId
exports.notifySubscribers = async (req, res, next) => {
  try {
    const { productId } = req.params;
    const { color, size } = req.body;

    const result = await exports.notifyWaitlistedCustomers(productId, color, size, false);
    if (!result.notifiedCount || result.notifiedCount === 0) {
      return res.json({
        message: 'No pending waitlist subscribers for this item or item still out of stock',
        notifiedCount: 0
      });
    }

    res.json({
      message: `Restock campaign started! Dispatching alerts to ${result.notifiedCount} waitlisted customers one after another in the background.`,
      notifiedCount: result.notifiedCount
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all subscriptions for admin overview
// @route   GET /api/notifications/admin/all
exports.adminGetSubscriptions = async (req, res, next) => {
  try {
    const subs = await NotificationSubscription.find()
      .populate('product', 'title slug images price salePrice stock')
      .populate('user', 'name phone')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    res.json(subs);
  } catch (error) {
    next(error);
  }
};
