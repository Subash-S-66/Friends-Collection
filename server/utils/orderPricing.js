const mongoose = require('mongoose');
const Product = require('../models/Product');
const Settings = require('../models/Settings');
const securityConfig = require('../config/securityConfig');
const { norm } = require('./inventoryManager');
const { normalizePhone, normalizeEmail, normalizeAddress } = require('./securityHelpers');

/**
 * Validates and normalizes customer name, primary/secondary phones, email, GSTIN, and Indian shipping address.
 */
function validateCustomerPayload(rawCustomer = {}) {
  if (!rawCustomer || typeof rawCustomer !== 'object') {
    return { ok: false, status: 400, message: 'Customer delivery details are required.' };
  }

  const name = String(rawCustomer.name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 100) {
    return { ok: false, status: 400, message: 'Customer full name must be between 2 and 100 characters.' };
  }

  const phoneNorm = normalizePhone(rawCustomer.phone);
  if (!phoneNorm.valid) {
    return { ok: false, status: 400, message: phoneNorm.error };
  }

  const emailNorm = normalizeEmail(rawCustomer.email);
  if (!emailNorm.valid) {
    return { ok: false, status: 400, message: emailNorm.error };
  }

  let secondaryPhone = '';
  if (rawCustomer.secondaryPhone && String(rawCustomer.secondaryPhone).trim()) {
    const secNorm = normalizePhone(rawCustomer.secondaryPhone);
    if (!secNorm.valid) {
      return { ok: false, status: 400, message: `Alternate ${secNorm.error.toLowerCase()}` };
    }
    if (secNorm.phone10 === phoneNorm.phone10) {
      return { ok: false, status: 400, message: 'Alternate phone number must be different from primary phone number.' };
    }
    secondaryPhone = secNorm.phone10;
  }

  const addrNorm = normalizeAddress(rawCustomer.address || {});
  if (!addrNorm.pincode || addrNorm.pincodeError) {
    return { ok: false, status: 400, message: addrNorm.pincodeError || 'Please enter a valid 6-digit PIN code.' };
  }
  if (!addrNorm.valid) {
    return { ok: false, status: 400, message: 'Complete delivery street, city, state, and PIN code are required.' };
  }

  const gstNumber = String(rawCustomer.gstNumber || '').trim().toUpperCase().slice(0, 20);

  return {
    ok: true,
    customer: {
      name,
      phone: phoneNorm.phone10,
      secondaryPhone,
      email: emailNorm.email,
      gstNumber,
      address: {
        street: addrNorm.street.slice(0, 220),
        city: addrNorm.city.slice(0, 80),
        state: addrNorm.state.slice(0, 80),
        pincode: addrNorm.pincode
      }
    },
    phoneInfo: phoneNorm,
    addressInfo: addrNorm
  };
}

/**
 * Loads authoritative shipping threshold, flat shipping fee, and global GST % from Settings.
 */
async function loadStorePricingSettings() {
  let freeShippingThreshold = 999;
  let standardShippingFee = 79;
  let gstRate = 5;

  try {
    const shipSetting = await Settings.findOne({ key: 'shippingCharge' }).lean();
    if (shipSetting?.value) {
      if (shipSetting.value.freeAbove !== undefined) {
        freeShippingThreshold = Math.max(0, Number(shipSetting.value.freeAbove) || 0);
      }
      if (shipSetting.value.amount !== undefined) {
        standardShippingFee = Math.max(0, Number(shipSetting.value.amount) || 0);
      }
    } else {
      const [thresholdSetting, feeSetting] = await Promise.all([
        Settings.findOne({ key: 'freeShippingThreshold' }).lean(),
        Settings.findOne({ key: 'shippingFee' }).lean()
      ]);
      if (thresholdSetting?.value !== undefined) {
        freeShippingThreshold = Math.max(0, Number(thresholdSetting.value) || 0);
      }
      if (feeSetting?.value !== undefined) {
        standardShippingFee = Math.max(0, Number(feeSetting.value) || 0);
      }
    }

    const invSettings = await Settings.findOne({ key: 'invoiceSettings' }).lean();
    if (invSettings?.value?.gstPercentage !== undefined) {
      gstRate = Math.max(0, Number(invSettings.value.gstPercentage) || 0);
    }
  } catch (err) {
    console.warn('[OrderPricing] Could not load store settings:', err.message);
  }

  return { freeShippingThreshold, standardShippingFee, gstRate };
}

/**
 * Resolves the best display image for an ordered product variant/color safely from DB fields.
 */
function resolveVariantImage(product, rawSize, rawColor, fallbackClientImage = '') {
  const targetSize = norm(rawSize);
  const targetColor = norm(rawColor);
  let resolved = '';

  if (Array.isArray(product.variants) && product.variants.length > 0) {
    let match = product.variants.find((v) => {
      const vSize = norm(v.size);
      const vColor = norm(v.color);
      return (
        (!targetSize || !vSize || vSize === targetSize || targetSize.startsWith(vSize)) &&
        (!targetColor || !vColor || vColor === targetColor)
      );
    });
    if (!match && targetSize) {
      match = product.variants.find((v) => {
        const vSize = norm(v.size);
        return vSize && (vSize === targetSize || targetSize.startsWith(vSize));
      });
    }
    if (!match && targetColor) {
      match = product.variants.find((v) => norm(v.color) === targetColor);
    }
    if (match?.image) resolved = match.image;
  }

  if (!resolved && targetColor && Array.isArray(product.colorImages)) {
    const colorMatch = product.colorImages.find((ci) => norm(ci.color) === targetColor);
    if (colorMatch?.image) resolved = colorMatch.image;
  }

  if (!resolved) {
    resolved = (Array.isArray(product.images) && product.images[0]) || fallbackClientImage || '';
  }

  return resolved;
}

/**
 * Single authoritative server-side cart validation & price computation for both COD and Razorpay.
 * Ignores all client-submitted prices, totals, shipping fees, and tax rates.
 */
async function buildVerifiedOrderPricing({
  items,
  sessionId = '',
  getEffectiveAvailableStock,
  requireCodEligible = false
}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, status: 400, message: 'No items in cart.' };
  }
  if (items.length > 50) {
    return { ok: false, status: 400, message: 'Too many line items in a single order.' };
  }

  const { freeShippingThreshold, standardShippingFee, gstRate } = await loadStorePricingSettings();
  let subtotal = 0;
  let totalQuantity = 0;
  let codEligibleAllItems = true;
  const orderItems = [];

  for (const rawItem of items) {
    const qty = Number(rawItem?.quantity);
    if (!Number.isInteger(qty) || qty < 1) {
      return {
        ok: false,
        status: 400,
        message: 'Invalid item quantity. Quantity must be a positive whole number.'
      };
    }
    if (qty > securityConfig.checkout.maxQtyPerItem) {
      return {
        ok: false,
        status: 400,
        message: `Maximum allowed quantity per item is ${securityConfig.checkout.maxQtyPerItem}.`
      };
    }
    totalQuantity += qty;
    if (totalQuantity > securityConfig.checkout.maxTotalQtyPerOrder) {
      return {
        ok: false,
        status: 400,
        message: `Maximum total items per order (${securityConfig.checkout.maxTotalQtyPerOrder}) exceeded. For bulk boutique orders, please contact us directly.`
      };
    }

    if (!rawItem?.product || !mongoose.isValidObjectId(rawItem.product)) {
      return { ok: false, status: 400, message: 'Invalid product identifier in cart.' };
    }

    const product = await Product.findById(rawItem.product).lean();
    if (!product) {
      return { ok: false, status: 400, message: 'One or more requested products were not found.' };
    }
    if (product.isActive === false) {
      return {
        ok: false,
        status: 400,
        message: `"${product.title}" is currently unavailable for purchase.`
      };
    }

    if (product.acceptCashOnDelivery === false) {
      codEligibleAllItems = false;
      if (requireCodEligible) {
        return {
          ok: false,
          status: 400,
          message: `Cash on Delivery is not available for "${product.title}". Please choose an online payment method or remove this item.`
        };
      }
    }

    const itemSize = typeof rawItem.size === 'string' ? rawItem.size.trim().slice(0, 50) : '';
    const itemColor = typeof rawItem.color === 'string' ? rawItem.color.trim().slice(0, 50) : '';

    const available = await getEffectiveAvailableStock(product._id, itemSize, itemColor, sessionId);
    if (available < qty) {
      return {
        ok: false,
        status: 400,
        isOutOfStock: true,
        available,
        message: `"${product.title}" ${itemSize ? `(${itemSize})` : ''} has insufficient stock (${available} available).`
      };
    }

    const authoritativePrice =
      product.salePrice !== null && product.salePrice !== undefined && Number(product.salePrice) > 0
        ? Number(product.salePrice)
        : Number(product.price);

    if (!Number.isFinite(authoritativePrice) || authoritativePrice <= 0) {
      return { ok: false, status: 400, message: `Invalid pricing configuration for "${product.title}".` };
    }

    const itemTotal = Math.round(authoritativePrice * qty * 100) / 100;
    subtotal = Math.round((subtotal + itemTotal) * 100) / 100;

    const hasSpecificGst =
      product.gstRate !== null &&
      product.gstRate !== undefined &&
      product.gstRate !== '' &&
      !isNaN(Number(product.gstRate));
    const itemGstRate = hasSpecificGst ? Math.max(0, Number(product.gstRate)) : gstRate;
    const itemTaxable = itemGstRate > 0 ? itemTotal / (1 + itemGstRate / 100) : itemTotal;
    const itemGstAmount = itemGstRate > 0 ? Math.round((itemTotal - itemTaxable) * 100) / 100 : 0;

    orderItems.push({
      product: product._id,
      title: product.title,
      price: authoritativePrice,
      size: itemSize,
      color: itemColor,
      quantity: qty,
      image: resolveVariantImage(product, itemSize, itemColor),
      gstRate: itemGstRate,
      gstAmount: itemGstAmount,
      isSpecificGst: hasSpecificGst
    });
  }

  const shippingCharge = subtotal >= freeShippingThreshold ? 0 : standardShippingFee;
  const totalGstAmount = Math.round(orderItems.reduce((sum, it) => sum + (it.gstAmount || 0), 0) * 100) / 100;
  const effectiveGstRate =
    subtotal - totalGstAmount > 0
      ? Math.round((totalGstAmount / (subtotal - totalGstAmount)) * 10000) / 100
      : gstRate;
  const grandTotalPaise = Math.round((subtotal + shippingCharge) * 100);

  return {
    ok: true,
    orderItems,
    totalAmount: subtotal,
    shippingCharge,
    gstRate: effectiveGstRate,
    gstAmount: totalGstAmount,
    grandTotalPaise,
    totalQuantity,
    codEligibleAllItems,
    freeShippingThreshold,
    standardShippingFee
  };
}

module.exports = {
  loadStorePricingSettings,
  resolveVariantImage,
  buildVerifiedOrderPricing,
  validateCustomerPayload
};
