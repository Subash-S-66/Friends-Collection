const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { setupTestEnv } = require('./testHarness');
const User = require('../models/User');
const Category = require('../models/Category');
const Product = require('../models/Product');
const Order = require('../models/Order');
const PaymentDraft = require('../models/PaymentDraft');

let ctx;
let adminToken;
let shopperToken;
let testProduct;
let zeroGstProduct;

const mockPayments = new Map();
const mockRazorpay = {
  orders: {
    create: async (opts) => ({
      id: `order_test_${crypto.randomBytes(6).toString('hex')}`,
      amount: opts.amount,
      currency: opts.currency
    })
  },
  payments: {
    fetch: async (payId) => mockPayments.get(payId) || null,
    refund: async (payId, opts) => ({
      id: `rfnd_${crypto.randomBytes(5).toString('hex')}`,
      payment_id: payId,
      amount: opts.amount,
      status: 'processed'
    })
  }
};

function signRazorpayPayment(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

function signWebhookBody(rawJson) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawJson)
    .digest('hex');
}

test.before(async () => {
  ctx = await setupTestEnv({ disableRateLimits: 'true' });
  ctx.app.set('razorpayClient', mockRazorpay);

  const [adminUser, shopperUser] = await Promise.all([
    User.create({
      name: 'Admin',
      email: 'pay.admin@example.com',
      password: 'Password123!',
      role: 'admin',
      isVerified: true
    }),
    User.create({
      name: 'Shopper',
      email: 'pay.shopper@example.com',
      phone: '9876549999',
      password: 'Password123!',
      role: 'user',
      isVerified: true
    })
  ]);

  adminToken = jwt.sign(
    { id: adminUser._id, tokenVersion: adminUser.tokenVersion, role: 'admin' },
    process.env.JWT_SECRET,
    { expiresIn: '1d' }
  );
  shopperToken = jwt.sign(
    { id: shopperUser._id, tokenVersion: shopperUser.tokenVersion, role: 'user' },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );

  const cat = await Category.create({ name: 'Kurtis', slug: 'kurtis', gender: 'women', isActive: true });
  testProduct = await Product.create({
    title: 'Anarkali Silk Dress',
    slug: 'anarkali-silk-dress',
    description: 'Handcrafted silk',
    price: 2000,
    salePrice: 1500,
    images: ['https://example.com/anarkali.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 10,
    isActive: true
  });

  zeroGstProduct = await Product.create({
    title: 'Cotton Scarf',
    slug: 'cotton-scarf',
    description: 'Zero GST item',
    price: 500,
    images: ['https://example.com/scarf.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 5,
    gstRate: 0,
    isActive: true
  });
});

test.after(async () => {
  if (ctx) await ctx.cleanup();
});

test('Payment Security: invalid signature, amount mismatch, payment reuse & concurrent verify+webhook race', async () => {
  const customer = {
    name: 'Meera Krishnan',
    phone: '9876549999',
    email: 'pay.shopper@example.com',
    address: { street: '45 Bazaar St', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' }
  };

  // 1. Create order calculates authoritative total (1500, free shipping above 999 -> 150000 paise)
  const createRes = await ctx.request('/api/payment/create-order', {
    method: 'POST',
    headers: { Authorization: `Bearer ${shopperToken}` },
    body: {
      items: [{ product: testProduct._id, quantity: 1, price: 10 }],
      customer
    }
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.json.amount, 150000);
  const rzpOrderId = createRes.json.razorpayOrderId;

  // 2. Forged payment signature rejected
  const forgedVerify = await ctx.request('/api/payment/verify', {
    method: 'POST',
    body: {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: 'pay_forged_001',
      razorpay_signature: 'deadbeef0000000000000000'
    }
  });
  assert.equal(forgedVerify.status, 400);

  // 3. Valid signature + tampered lesser paid amount rejected
  mockPayments.set('pay_short_001', {
    id: 'pay_short_001',
    order_id: rzpOrderId,
    amount: 100, // Only 1 INR!
    currency: 'INR',
    status: 'captured'
  });
  const mismatchVerify = await ctx.request('/api/payment/verify', {
    method: 'POST',
    body: {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: 'pay_short_001',
      razorpay_signature: signRazorpayPayment(rzpOrderId, 'pay_short_001')
    }
  });
  assert.equal(mismatchVerify.status, 400);

  // Reset draft to pending for concurrent verify + webhook test
  await PaymentDraft.updateOne({ razorpayOrderId: rzpOrderId }, { $set: { status: 'pending' } });

  const realPayId = 'pay_valid_concurrent_001';
  mockPayments.set(realPayId, {
    id: realPayId,
    order_id: rzpOrderId,
    amount: 150000,
    currency: 'INR',
    status: 'captured'
  });

  const webhookPayload = JSON.stringify({
    id: 'evt_concurrent_001',
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: realPayId,
          order_id: rzpOrderId,
          amount: 150000,
          currency: 'INR',
          status: 'captured'
        }
      }
    }
  });

  // 4. Fire /verify and /webhook concurrently -> stock must drop by strictly 1 (10 -> 9), only 1 order created
  const [verRes, whRes] = await Promise.all([
    ctx.request('/api/payment/verify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${shopperToken}` },
      body: {
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: realPayId,
        razorpay_signature: signRazorpayPayment(rzpOrderId, realPayId)
      }
    }),
    ctx.request('/api/payment/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-razorpay-signature': signWebhookBody(webhookPayload)
      },
      rawBody: webhookPayload
    })
  ]);

  assert.ok([200, 409].includes(verRes.status));
  assert.equal(whRes.status, 200);

  const matchingOrders = await Order.find({ orderId: rzpOrderId });
  assert.equal(matchingOrders.length, 1);

  const prodAfter = await Product.findById(testProduct._id);
  assert.equal(prodAfter.stock, 9);

  // 5. Duplicate webhook replay returns duplicate: true and does NOT touch stock
  const whReplay = await ctx.request('/api/payment/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-razorpay-signature': signWebhookBody(webhookPayload)
    },
    rawBody: webhookPayload
  });
  assert.equal(whReplay.status, 200);
  assert.equal(whReplay.json.duplicate, true);

  // 6. Unsigned webhook rejected (fail-closed)
  const whUnsigned = await ctx.request('/api/payment/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    rawBody: webhookPayload
  });
  assert.equal(whUnsigned.status, 400);

  // 7. Reusing same paymentId on a second Razorpay order is rejected
  const createRes2 = await ctx.request('/api/payment/create-order', {
    method: 'POST',
    body: { items: [{ product: testProduct._id, quantity: 1 }], customer }
  });
  const rzpOrderId2 = createRes2.json.razorpayOrderId;
  const reuseRes = await ctx.request('/api/payment/verify', {
    method: 'POST',
    body: {
      razorpay_order_id: rzpOrderId2,
      razorpay_payment_id: realPayId,
      razorpay_signature: signRazorpayPayment(rzpOrderId2, realPayId)
    }
  });
  assert.equal(reuseRes.status, 409);

  // 8. Non-admin cannot trigger refund; Admin CAN trigger refund -> stock restored ONCE
  const unauthRefund = await ctx.request(`/api/payment/admin/refund/${rzpOrderId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${shopperToken}` }
  });
  assert.equal(unauthRefund.status, 403);

  const adminRefund = await ctx.request(`/api/payment/admin/refund/${rzpOrderId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { reason: 'Size exchange refund' }
  });
  assert.equal(adminRefund.status, 200);
  const prodRefunded = await Product.findById(testProduct._id);
  assert.equal(prodRefunded.stock, 10);
});

test('DB, IDOR, Invoice PDF, ReDoS & Settings Security Checks', async () => {
  // 1. Sample invoice PDF endpoint now requires admin auth (prevents unauthenticated path traversal / DoS)
  const unauthSample = await ctx.request('/api/orders/invoice/sample/pdf', {
    method: 'POST',
    body: { invoiceSettings: { signatureImage: '../../.env.production' } }
  });
  assert.equal(unauthSample.status, 401);

  // 2. Invoice PDF with 0% GST does NOT crash with undefined orderSubtotal
  const zeroGstOrder = await Order.create({
    items: [{ product: zeroGstProduct._id, title: zeroGstProduct.title, price: 500, quantity: 1, gstRate: 0, gstAmount: 0 }],
    customer: {
      name: 'Divya Rao',
      phone: '9876500999',
      email: 'divya@example.com',
      address: { street: '10 Park Lane', city: 'Chennai', state: 'Tamil Nadu', pincode: '600002' }
    },
    totalAmount: 500,
    shippingCharge: 0,
    gstRate: 0,
    gstAmount: 0,
    paymentMethod: 'cod',
    status: 'order_received',
    paymentStatus: 'payment_pending'
  });

  const pdfRes = await ctx.request(`/api/orders/${zeroGstOrder.orderId}/invoice.pdf?phone=9876500999`);
  assert.equal(pdfRes.status, 200);
  assert.ok(pdfRes.headers.get('content-type').includes('application/pdf'));
  assert.ok(pdfRes.text.startsWith('%PDF'));

  // 3. Anonymous tracking masks PII (name, street, email, phone)
  const anonTrack = await ctx.request(`/api/orders/track/${zeroGstOrder.orderId}`);
  assert.equal(anonTrack.status, 200);
  assert.equal(anonTrack.json.customer.address.street, '**** (Hidden for Privacy)');
  assert.ok(anonTrack.json.customer.name.includes('***'));
  assert.ok(anonTrack.json.customer.phone.includes('*'));

  // 4. Phone lookup requires authentication and blocks cross-customer scraping
  const unauthByPhone = await ctx.request('/api/orders/by-phone/9876500999');
  assert.equal(unauthByPhone.status, 401);

  const shopperScraping = await ctx.request('/api/orders/by-phone/9876500999', {
    headers: { Authorization: `Bearer ${shopperToken}` }
  });
  assert.equal(shopperScraping.status, 200);
  assert.equal(shopperScraping.json.length, 0);

  // 5. Settings key allowlist rejects arbitrary keys
  const badSetting = await ctx.request('/api/settings/admin/arbitraryMaliciousKey', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { value: { evil: true } }
  });
  assert.equal(badSetting.status, 400);

  // 6. NoSQL operator injection and ReDoS search handled cleanly without error
  const nosqlAttempt = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { email: { $ne: null }, password: { $gt: '' } }
  });
  assert.equal(nosqlAttempt.status, 400);

  const redosAttempt = await ctx.request('/api/products/admin/all?search=((((((((((a%2B)%2B)%2B)%2B', {
    headers: { Authorization: `Bearer ${adminToken}` }
  });
  assert.equal(redosAttempt.status, 200);

  // 7. Typo-tolerant Fuzzy Search (umbe / umberla -> Umbrella) & inactive exclusion
  const umbCat = await Category.create({ name: 'Umbrella Kurtis', slug: 'umbrella-kurtis', gender: 'women', isActive: true });
  await Product.create({
    title: 'Umbrella Anarkali Gown',
    slug: 'umbrella-anarkali-gown',
    description: 'Flowing festive gown',
    price: 2200,
    images: ['https://example.com/umb.jpg'],
    category: umbCat._id,
    gender: 'women',
    stock: 4,
    isActive: true
  });
  await Product.create({
    title: 'Hidden Umbrella Skirt',
    slug: 'hidden-umbrella-skirt',
    description: 'Should never appear',
    price: 900,
    images: ['https://example.com/hid.jpg'],
    category: umbCat._id,
    gender: 'women',
    stock: 4,
    isActive: false
  });
  const { invalidateSearchIndex } = require('../utils/fuzzySearch');
  invalidateSearchIndex();

  const suggUmbe = await ctx.request('/api/products/search/suggestions?q=umbe');
  assert.equal(suggUmbe.status, 200);
  assert.ok(suggUmbe.json.products.some((p) => p.title === 'Umbrella Anarkali Gown'));
  assert.equal(suggUmbe.json.products.some((p) => p.title === 'Hidden Umbrella Skirt'), false);
  assert.ok(suggUmbe.json.categories.some((c) => c.name === 'Umbrella Kurtis'));

  const shopUmberla = await ctx.request('/api/products?search=umberla');
  assert.equal(shopUmberla.status, 200);
  assert.equal(shopUmberla.json.fuzzyMatched, true);
  assert.ok(shopUmberla.json.products.some((p) => p.title === 'Umbrella Anarkali Gown'));

  // 8. Admin invoiceSettings PUT preserves existing signatureImage (OTP gate cannot be bypassed)
  const Settings = require('../models/Settings');
  await Settings.updateOne(
    { key: 'invoiceSettings' },
    { $set: { key: 'invoiceSettings', value: { storeName: 'Friends Collection', signatureImage: '/uploads/verified-sig.png' } } },
    { upsert: true }
  );
  const putInvoiceRes = await ctx.request('/api/settings/admin/invoiceSettings', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { value: { storeName: 'Friends Collection Updated', signatureImage: '/uploads/forged-sig.png' } }
  });
  assert.equal(putInvoiceRes.status, 200);
  const savedInv = await Settings.findOne({ key: 'invoiceSettings' }).lean();
  assert.equal(savedInv.value.signatureImage, '/uploads/verified-sig.png');

  // 9. Partial Razorpay refund keeps order active and does NOT restore all inventory
  const partialCreate = await ctx.request('/api/payment/create-order', {
    method: 'POST',
    body: {
      items: [{ product: testProduct._id, quantity: 1 }],
      customer: {
        name: 'Partial Buyer',
        phone: '9876543211',
        email: 'partial@example.com',
        address: { street: '45 Anna Salai', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' }
      }
    }
  });
  assert.equal(partialCreate.status, 200);
  const pRzpOrderId = partialCreate.json.razorpayOrderId;
  const pPayId = 'pay_partial_' + crypto.randomBytes(4).toString('hex');
  mockPayments.set(pPayId, {
    id: pPayId,
    order_id: pRzpOrderId,
    status: 'captured',
    amount: partialCreate.json.amount,
    currency: 'INR',
    method: 'upi'
  });
  const pVerify = await ctx.request('/api/payment/verify', {
    method: 'POST',
    body: {
      razorpay_order_id: pRzpOrderId,
      razorpay_payment_id: pPayId,
      razorpay_signature: signRazorpayPayment(pRzpOrderId, pPayId)
    }
  });
  assert.equal(pVerify.status, 200);
  const stockAfterPurchase = (await Product.findById(testProduct._id)).stock;

  const partialRefundRes = await ctx.request(`/api/payment/admin/refund/${pRzpOrderId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { amountPaise: 20000, reason: 'Partial goodwill adjustment' }
  });
  assert.equal(partialRefundRes.status, 200);
  const updatedPartialOrder = await Order.findOne({
    $or: [{ orderId: pRzpOrderId }, { 'paymentDetails.razorpayOrderId': pRzpOrderId }]
  });
  assert.equal(updatedPartialOrder.paymentStatus, 'refund_processing');
  assert.equal(updatedPartialOrder.paymentDetails.refundAmount, 200);
  assert.equal(updatedPartialOrder.stockRestored, false);
  assert.notEqual(updatedPartialOrder.status, 'cancelled');
  const stockAfterPartial = (await Product.findById(testProduct._id)).stock;
  assert.equal(stockAfterPartial, stockAfterPurchase);

  // 10. Concurrent 2-device Razorpay checkout on last 1 item -> strictly 1 succeeds, loser auto-refunded
  const lastPiece = await Product.create({
    title: 'Last Piece Kanjeevaram',
    slug: 'last-piece-kanjeevaram',
    description: 'Single piece silk saree',
    price: 2500,
    images: ['https://example.com/kanjeevaram.jpg'],
    category: umbCat._id,
    gender: 'women',
    stock: 1,
    isActive: true
  });
  const baseCustomer = {
    name: 'Race Buyer',
    phone: '9876501111',
    email: 'race1@example.com',
    address: { street: '11 Silk St', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' }
  };
  const [c1, c2] = await Promise.all([
    ctx.request('/api/payment/create-order', {
      method: 'POST',
      body: { items: [{ product: lastPiece._id, quantity: 1 }], customer: { ...baseCustomer, phone: '9876501111', email: 'race1@example.com' } }
    }),
    ctx.request('/api/payment/create-order', {
      method: 'POST',
      body: { items: [{ product: lastPiece._id, quantity: 1 }], customer: { ...baseCustomer, phone: '9876502222', email: 'race2@example.com' } }
    })
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);

  const pay1 = 'pay_last1_' + crypto.randomBytes(3).toString('hex');
  const pay2 = 'pay_last2_' + crypto.randomBytes(3).toString('hex');
  mockPayments.set(pay1, { id: pay1, order_id: c1.json.razorpayOrderId, status: 'captured', amount: c1.json.amount, currency: 'INR', method: 'upi' });
  mockPayments.set(pay2, { id: pay2, order_id: c2.json.razorpayOrderId, status: 'captured', amount: c2.json.amount, currency: 'INR', method: 'upi' });

  const [v1, v2] = await Promise.all([
    ctx.request('/api/payment/verify', {
      method: 'POST',
      body: { razorpay_order_id: c1.json.razorpayOrderId, razorpay_payment_id: pay1, razorpay_signature: signRazorpayPayment(c1.json.razorpayOrderId, pay1) }
    }),
    ctx.request('/api/payment/verify', {
      method: 'POST',
      body: { razorpay_order_id: c2.json.razorpayOrderId, razorpay_payment_id: pay2, razorpay_signature: signRazorpayPayment(c2.json.razorpayOrderId, pay2) }
    })
  ]);

  const winners = [v1, v2].filter((r) => r.status === 200);
  const losers = [v1, v2].filter((r) => r.status === 409);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].json.isOutOfStock, true);
  assert.equal(losers[0].json.autoRefunded, true);
  assert.ok(losers[0].json.refundId);
  const lastPieceAfter = await Product.findById(lastPiece._id);
  assert.equal(lastPieceAfter.stock, 0);

  // 11. Variant concurrency bug regression: 2 buyers order Size S (stock: 1) simultaneously while M=1, L=2 exist
  // Strictly 1 order succeeds, S becomes 0, M MUST remain 1 (never -1!)
  const variantDress = await Product.create({
    title: 'Variant Kurti Set',
    slug: 'variant-kurti-set',
    description: 'S/M/L stock test',
    price: 1800,
    images: ['https://example.com/kurti.jpg'],
    category: umbCat._id,
    gender: 'women',
    stock: 4,
    variants: [
      { size: 'S', color: 'Maroon', stock: 1 },
      { size: 'M', color: 'Maroon', stock: 1 },
      { size: 'L', color: 'Maroon', stock: 2 }
    ],
    isActive: true
  });
  const [vc1, vc2] = await Promise.all([
    ctx.request('/api/payment/create-order', {
      method: 'POST',
      body: {
        items: [{ product: variantDress._id, quantity: 1, size: 'S', color: 'Maroon' }],
        customer: { ...baseCustomer, phone: '9876503333', email: 'v1@example.com' }
      }
    }),
    ctx.request('/api/payment/create-order', {
      method: 'POST',
      body: {
        items: [{ product: variantDress._id, quantity: 1, size: 'S', color: 'Maroon' }],
        customer: { ...baseCustomer, phone: '9876504444', email: 'v2@example.com' }
      }
    })
  ]);
  assert.equal(vc1.status, 200);
  assert.equal(vc2.status, 200);

  const vp1 = 'pay_var1_' + crypto.randomBytes(3).toString('hex');
  const vp2 = 'pay_var2_' + crypto.randomBytes(3).toString('hex');
  mockPayments.set(vp1, { id: vp1, order_id: vc1.json.razorpayOrderId, status: 'captured', amount: vc1.json.amount, currency: 'INR', method: 'upi' });
  mockPayments.set(vp2, { id: vp2, order_id: vc2.json.razorpayOrderId, status: 'captured', amount: vc2.json.amount, currency: 'INR', method: 'upi' });

  const [vv1, vv2] = await Promise.all([
    ctx.request('/api/payment/verify', {
      method: 'POST',
      body: { razorpay_order_id: vc1.json.razorpayOrderId, razorpay_payment_id: vp1, razorpay_signature: signRazorpayPayment(vc1.json.razorpayOrderId, vp1) }
    }),
    ctx.request('/api/payment/verify', {
      method: 'POST',
      body: { razorpay_order_id: vc2.json.razorpayOrderId, razorpay_payment_id: vp2, razorpay_signature: signRazorpayPayment(vc2.json.razorpayOrderId, vp2) }
    })
  ]);

  assert.equal([vv1, vv2].filter((r) => r.status === 200).length, 1);
  const varLosers = [vv1, vv2].filter((r) => r.status === 409 && r.json.autoRefunded === true);
  assert.equal(varLosers.length, 1);
  assert.ok(varLosers[0].json.refundId);
  assert.ok(varLosers[0].json.paymentId);
  assert.ok(varLosers[0].json.razorpayOrderId);
  assert.equal(varLosers[0].json.refundDays, '5–7 business days');

  // Verify losing concurrent checkout also persisted an Amazon-style soldOutAutoRefund Order record for User & Admin visibility
  const loserOrderRecord = await Order.findOne({ orderId: varLosers[0].json.razorpayOrderId }).lean();
  assert.ok(loserOrderRecord);
  assert.equal(loserOrderRecord.status, 'cancelled');
  assert.equal(loserOrderRecord.soldOutAutoRefund, true);
  assert.equal(loserOrderRecord.stockRestored, true);
  assert.equal(loserOrderRecord.paymentStatus, 'refund_processing');
  assert.equal(loserOrderRecord.paymentDetails?.refundId, varLosers[0].json.refundId);

  // Replaying verify on soldOutAutoRefund order still returns 409 (never 200!)
  const replayLoser = await ctx.request('/api/payment/verify', {
    method: 'POST',
    body: {
      razorpay_order_id: varLosers[0].json.razorpayOrderId,
      razorpay_payment_id: varLosers[0].json.paymentId,
      razorpay_signature: signRazorpayPayment(varLosers[0].json.razorpayOrderId, varLosers[0].json.paymentId)
    }
  });
  assert.equal(replayLoser.status, 409);
  assert.equal(replayLoser.json.isOutOfStock, true);

  const { sendAutoRefundOutOfStockEmail } = require('../utils/emailService');
  const refundMailRes = await sendAutoRefundOutOfStockEmail({
    to: 'race.loser@example.com',
    customerName: 'Race Loser',
    customerPhone: '9876504444',
    items: [{ title: 'Variant Kurti Set', size: 'S', color: 'Maroon', quantity: 1 }],
    amountInr: varLosers[0].json.amountInr,
    razorpayOrderId: varLosers[0].json.razorpayOrderId,
    razorpayPaymentId: varLosers[0].json.paymentId,
    refundId: varLosers[0].json.refundId,
    autoRefunded: true
  });
  assert.equal(refundMailRes.success, true);

  const updatedVariantDress = await Product.findById(variantDress._id);
  const vS = updatedVariantDress.variants.find((v) => v.size === 'S');
  const vM = updatedVariantDress.variants.find((v) => v.size === 'M');
  const vL = updatedVariantDress.variants.find((v) => v.size === 'L');
  assert.equal(vS.stock, 0);
  assert.equal(vM.stock, 1);
  assert.equal(vL.stock, 2);
  assert.equal(updatedVariantDress.stock, 3);

  // 12. Variant-level auto-restock notification: S (0 -> 2) notifies Size S waiter even while M=5, keeps L=0 waiter pending
  const NotificationSubscription = require('../models/NotificationSubscription');
  const notifyDress = await Product.create({
    title: 'Variant Notify Anarkali',
    slug: 'variant-notify-anarkali',
    description: 'Variant waitlist test',
    price: 2100,
    images: ['https://example.com/anarkali-notify.jpg'],
    category: umbCat._id,
    gender: 'women',
    stock: 5,
    variants: [
      { size: 'S', color: 'Maroon', stock: 0 },
      { size: 'M', color: 'Maroon', stock: 5 },
      { size: 'L', color: 'Maroon', stock: 0 }
    ],
    isActive: true
  });

  const subS = await ctx.request('/api/notifications/subscribe', {
    method: 'POST',
    body: { productId: notifyDress._id, color: 'Maroon', size: 'S', email: 'waiter.s@example.com', name: 'Waiter S' }
  });
  const subL = await ctx.request('/api/notifications/subscribe', {
    method: 'POST',
    body: { productId: notifyDress._id, color: 'Maroon', size: 'L', email: 'waiter.l@example.com', name: 'Waiter L' }
  });
  assert.equal(subS.status, 200);
  assert.equal(subL.status, 200);

  // Admin saves product changing ONLY S from 0 to 2 (total stock was already 5 -> 7!)
  const adminSave = await ctx.request(`/api/products/admin/${notifyDress._id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: {
      variants: JSON.stringify([
        { size: 'S', color: 'Maroon', stock: 2 },
        { size: 'M', color: 'Maroon', stock: 5 },
        { size: 'L', color: 'Maroon', stock: 0 }
      ])
    }
  });
  assert.equal(adminSave.status, 200);

  // Poll briefly for background dispatchWorker to delete S subscription after sending mock email
  for (let i = 0; i < 20; i++) {
    const remainingS = await NotificationSubscription.findOne({ product: notifyDress._id, 'variant.size': 'S' });
    if (!remainingS) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const stillWaitingS = await NotificationSubscription.findOne({ product: notifyDress._id, 'variant.size': 'S' });
  const stillWaitingL = await NotificationSubscription.findOne({ product: notifyDress._id, 'variant.size': 'L' });
  assert.equal(stillWaitingS, null);
  assert.ok(stillWaitingL);
  assert.equal(stillWaitingL.notified, false);

  // 13. Order confirmation & invoice PDF email succeeds cleanly for both Razorpay & COD orders (and splits comma CLIENT_URL)
  const { sendOrderConfirmationEmail } = require('../utils/emailService');
  const prevClientUrl = process.env.CLIENT_URL;
  process.env.CLIENT_URL = 'https://friends-collection.vercel.app,https://preview.vercel.app';
  const rzpOrderDoc = await Order.findOne({ 'paymentDetails.razorpayOrderId': pRzpOrderId });
  const rzpEmailRes = await sendOrderConfirmationEmail({ order: rzpOrderDoc });
  assert.equal(rzpEmailRes.success, true);

  const codEmailRes = await sendOrderConfirmationEmail({ order: zeroGstOrder });
  assert.equal(codEmailRes.success, true);
  process.env.CLIENT_URL = prevClientUrl;

  // Verify optimized invoice PDF stays compact (< 150 KB raw) so mail-service never hits 413 attachment limits
  const { generateInvoicePdf } = require('../utils/invoiceGenerator');
  const compactPdfBuf = await generateInvoicePdf(rzpOrderDoc);
  assert.ok(compactPdfBuf.length < 150 * 1024, `Expected compact PDF < 150KB, got ${compactPdfBuf.length} bytes`);

  // 14. Strict per-size wishlist isolation from total stock = 0:
  // Product starts with S=0, M=0 (stock=0). Shoppers wishlist S and M.
  // Adding ONLY M=2 notifies ONLY M (NOT S!). Later adding ONLY S=2 notifies S!
  const zeroAllDress = await Product.create({
    title: 'Zero Stock Size Isolation Dress',
    slug: 'zero-stock-size-isolation-dress',
    description: 'Strict per-size restock test',
    price: 1999,
    images: ['https://example.com/isolation.jpg'],
    category: umbCat._id,
    gender: 'women',
    stock: 0,
    variants: [
      { size: 'S', color: 'Maroon', stock: 0 },
      { size: 'M', color: 'Maroon', stock: 0 }
    ],
    isActive: true
  });

  await ctx.request('/api/notifications/subscribe', {
    method: 'POST',
    body: { productId: zeroAllDress._id, color: 'Maroon', size: 'S', email: 'only.s@example.com', name: 'Only S' }
  });
  await ctx.request('/api/notifications/subscribe', {
    method: 'POST',
    body: { productId: zeroAllDress._id, color: 'Maroon', size: 'M', email: 'only.m@example.com', name: 'Only M' }
  });

  // Step A: Admin restocks ONLY M (0 -> 2), leaving S at 0 (total stock goes 0 -> 2)
  const restockMOnly = await ctx.request(`/api/products/admin/${zeroAllDress._id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: {
      variants: JSON.stringify([
        { size: 'S', color: 'Maroon', stock: 0 },
        { size: 'M', color: 'Maroon', stock: 2 }
      ])
    }
  });
  assert.equal(restockMOnly.status, 200);

  for (let i = 0; i < 20; i++) {
    const mSub = await NotificationSubscription.findOne({ product: zeroAllDress._id, 'variant.size': 'M' });
    if (!mSub) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  assert.equal(await NotificationSubscription.findOne({ product: zeroAllDress._id, 'variant.size': 'M' }), null);
  const sSubStillPending = await NotificationSubscription.findOne({ product: zeroAllDress._id, 'variant.size': 'S' });
  assert.ok(sSubStillPending);
  assert.equal(sSubStillPending.notified, false);

  // User removes L waitlist item via DELETE /api/notifications/unsubscribe
  await ctx.request('/api/notifications/subscribe', {
    method: 'POST',
    body: { productId: zeroAllDress._id, color: 'Maroon', size: 'L', email: 'remove.me@example.com', name: 'Remove Me' }
  });
  const unsubRes = await ctx.request('/api/notifications/unsubscribe', {
    method: 'DELETE',
    body: { productId: zeroAllDress._id, color: 'Maroon', size: 'L', email: 'remove.me@example.com' }
  });
  assert.equal(unsubRes.status, 200);
  assert.equal(unsubRes.json.removed, true);
  assert.equal(await NotificationSubscription.findOne({ product: zeroAllDress._id, 'variant.size': 'L', email: 'remove.me@example.com' }), null);
  // Size S waiter for another user remains untouched
  assert.ok(await NotificationSubscription.findOne({ product: zeroAllDress._id, 'variant.size': 'S', email: 'only.s@example.com' }));

  // Step B: Admin later restocks S (0 -> 2) -> now S gets notified cleanly
  const restockSThen = await ctx.request(`/api/products/admin/${zeroAllDress._id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: {
      variants: JSON.stringify([
        { size: 'S', color: 'Maroon', stock: 2 },
        { size: 'M', color: 'Maroon', stock: 2 }
      ])
    }
  });
  assert.equal(restockSThen.status, 200);

  for (let i = 0; i < 20; i++) {
    const sSub = await NotificationSubscription.findOne({ product: zeroAllDress._id, 'variant.size': 'S' });
    if (!sSub) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(await NotificationSubscription.findOne({ product: zeroAllDress._id, 'variant.size': 'S' }), null);
});

test('15. Trending Tag In-Stock Fallback & Custom Section CTA Collection', async () => {
  const Settings = require('../models/Settings');
  const cat = await Category.findOne({ gender: 'women' });
  assert.ok(cat);

  // Ensure no pre-existing product has trending tag or isFeatured=true so fallback is deterministic
  await Product.updateMany({}, { $pull: { tags: { $in: ['trending', 'Trending'] } }, $set: { isFeatured: false } });
  // Trigger cache flush via admin settings update
  await ctx.request('/api/settings/admin/homepageCuration', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: {
      value: {
        trendingSection: { mode: 'default', ctaResultType: 'default', ctaProductIds: [] }
      }
    }
  });

  // 1) Zero trending tags & zero featured -> automatic smart fallback returns in-stock active products
  const fallbackRes = await ctx.request('/api/products?tag=trending');
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.json.smartFallback, true);
  assert.ok(Array.isArray(fallbackRes.json.products) && fallbackRes.json.products.length > 0);
  assert.ok(fallbackRes.json.products.every((p) => p.stock > 0));

  // 2) Create two products and configure custom CTA collection order for trendingSection
  const itemA = await Product.create({
    title: 'CTA Item Alpha Dress',
    slug: `cta-item-alpha-${Date.now()}`,
    description: 'Alpha dress for CTA test',
    price: 2299,
    images: ['https://example.com/alpha.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 4,
    variants: [{ size: 'M', color: 'Black', stock: 4 }],
    isFeatured: true,
    isActive: true
  });

  const itemB = await Product.create({
    title: 'CTA Item Beta Saree',
    slug: `cta-item-beta-${Date.now()}`,
    description: 'Beta saree for CTA test',
    price: 3499,
    images: ['https://example.com/beta.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 6,
    variants: [{ size: 'Free Size', color: 'Gold', stock: 6 }],
    isActive: true
  });

  const saveCurationRes = await ctx.request('/api/settings/admin/homepageCuration', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: {
      value: {
        trendingSection: {
          mode: 'default',
          ctaText: 'Shop Picks',
          ctaResultType: 'custom_products',
          ctaProductIds: [String(itemB._id), String(itemA._id)]
        }
      }
    }
  });
  assert.equal(saveCurationRes.status, 200);

  // Featured product matches tag=trending directly without needing empty fallback
  const featuredRes = await ctx.request('/api/products?tag=trending');
  assert.equal(featuredRes.status, 200);
  assert.ok(featuredRes.json.products.some((p) => String(p._id) === String(itemA._id)));

  // Collection endpoint preserves exact configured CTA product order: [itemB, itemA]
  const collectionRes = await ctx.request('/api/products?collection=trendingSection');
  assert.equal(collectionRes.status, 200);
  assert.equal(collectionRes.json.products.length, 2);
  assert.equal(String(collectionRes.json.products[0]._id), String(itemB._id));
  assert.equal(String(collectionRes.json.products[1]._id), String(itemA._id));

  // Verify persisted setting contains ctaText & ctaProductIds
  const savedDoc = await Settings.findOne({ key: 'homepageCuration' }).lean();
  assert.equal(savedDoc?.value?.trendingSection?.ctaText, 'Shop Picks');
});
