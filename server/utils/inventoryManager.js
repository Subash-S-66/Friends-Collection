const Product = require('../models/Product');

// Helper to normalize strings for robust variant size/color matching
const norm = (s) => (s || '').toString().trim().toLowerCase();

/**
 * Matches a variant subdocument deterministically: exact size+color match takes precedence
 * over loose prefix/partial size matching so "S" can never match the wrong variant.
 */
function findMatchingVariant(variants, size = '', color = '') {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  const itemSize = norm(size);
  const itemColor = norm(color);

  const exact = variants.find(
    (v) =>
      (!itemSize || norm(v.size) === itemSize) &&
      (!itemColor || norm(v.color) === itemColor)
  );
  if (exact) return exact;

  return (
    variants.find(
      (v) =>
        (!itemSize || !v.size || norm(v.size) === itemSize || itemSize.startsWith(norm(v.size))) &&
        (!itemColor || !v.color || norm(v.color) === itemColor)
    ) || null
  );
}

/**
 * Atomically deducts inventory for order items using MongoDB optimistic concurrency control.
 * Guarantees that if two customers attempt to purchase the final remaining inventory concurrently,
 * exactly one customer succeeds and the other receives a clear out-of-stock notification,
 * preventing race conditions or overselling (like Amazon and Flipkart).
 *
 * If any single item in the order has insufficient stock at the atomic update stage,
 * all previously deducted items in this transaction are immediately rolled back and restored.
 *
 * @param {Array} items - Array of { product: string|ObjectId, quantity: number, size?: string, color?: string, title?: string }
 * @returns {Promise<{ success: boolean, deductedItems: Array, failedItem?: object, error?: string }>}
 */
async function deductOrderStockAtomically(items) {
  const deductedItems = [];

  for (const item of items) {
    const qty = Number(item.quantity);
    if (!Number.isInteger(qty) || qty < 1) {
      await rollbackStockDeduction(deductedItems);
      return {
        success: false,
        error: 'Invalid item quantity. Quantity must be a positive whole number.',
        failedItem: item
      };
    }
    const productId = (item.product?._id || item.product || '').toString();

    const product = await Product.findById(productId);
    if (!product || product.isActive === false) {
      await rollbackStockDeduction(deductedItems);
      return {
        success: false,
        error: !product
          ? `Product not found: ${item.title || productId}`
          : `"${product.title}" is currently unavailable.`,
        failedItem: item
      };
    }

    const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
    const matchedVariant = hasVariants
      ? findMatchingVariant(product.variants, item.size, item.color)
      : null;

    if (hasVariants && !matchedVariant) {
      await rollbackStockDeduction(deductedItems);
      return {
        success: false,
        failedItem: item,
        error: `Selected option for "${product.title}" is currently unavailable.`
      };
    }

    let updatedProduct = null;

    if (matchedVariant) {
      // Atomic $elemMatch guarantees BOTH _id AND stock >= qty hold on the SAME variant element
      // so MongoDB's positional $inc strictly decrements that exact matched variant (never a sibling size).
      updatedProduct = await Product.findOneAndUpdate(
        {
          _id: product._id,
          stock: { $gte: qty },
          variants: {
            $elemMatch: {
              _id: matchedVariant._id,
              stock: { $gte: qty }
            }
          }
        },
        {
          $inc: {
            stock: -qty,
            'variants.$.stock': -qty
          }
        },
        { new: true }
      );
    } else {
      // Atomic condition: product total stock >= qty
      updatedProduct = await Product.findOneAndUpdate(
        {
          _id: product._id,
          stock: { $gte: qty }
        },
        {
          $inc: {
            stock: -qty
          }
        },
        { new: true }
      );
    }

    if (!updatedProduct) {
      // CONCURRENCY RACE CONDITION PREVENTED!
      // Another user bought the item right at this millisecond.
      await rollbackStockDeduction(deductedItems);
      return {
        success: false,
        failedItem: item,
        error: `"${product.title}" ${item.size ? `(${item.size})` : ''} was just purchased by another shopper and is now out of stock.`
      };
    }

    deductedItems.push({
      productId: product._id,
      variantId: matchedVariant ? matchedVariant._id : null,
      quantity: qty
    });
  }

  return {
    success: true,
    deductedItems
  };
}

/**
 * Rolls back stock deductions if an order fails or cannot be completed.
 * Re-increments the exact variant and total stock atomically.
 *
 * @param {Array} deductedItems - Array of { productId, variantId, quantity }
 */
async function rollbackStockDeduction(deductedItems) {
  if (!Array.isArray(deductedItems) || deductedItems.length === 0) return;

  for (const entry of deductedItems) {
    try {
      const qty = Number(entry.quantity);
      if (!Number.isInteger(qty) || qty <= 0) continue;
      if (entry.variantId) {
        await Product.updateOne(
          { _id: entry.productId, 'variants._id': entry.variantId },
          { $inc: { stock: qty, 'variants.$.stock': qty } }
        );
      } else {
        await Product.updateOne(
          { _id: entry.productId },
          { $inc: { stock: qty } }
        );
      }
    } catch (err) {
      console.error(`Error rolling back stock for product ${entry.productId}:`, err.message);
    }
  }
}

/**
 * Atomically restores inventory for cancelled/refunded order items using $inc.
 */
async function restoreOrderItemsAtomically(orderItems) {
  if (!Array.isArray(orderItems) || orderItems.length === 0) return;
  const entries = [];
  for (const item of orderItems) {
    const qty = Number(item.quantity);
    if (!item.product || !Number.isInteger(qty) || qty <= 0) continue;
    const prod = await Product.findById(item.product).select('_id variants');
    if (!prod) continue;
    const matchedVariant = findMatchingVariant(prod.variants, item.size, item.color);
    entries.push({
      productId: prod._id,
      variantId: matchedVariant ? matchedVariant._id : null,
      quantity: qty
    });
  }
  await rollbackStockDeduction(entries);
}

module.exports = {
  deductOrderStockAtomically,
  rollbackStockDeduction,
  restoreOrderItemsAtomically,
  findMatchingVariant,
  norm
};
