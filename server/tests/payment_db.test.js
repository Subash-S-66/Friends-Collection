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
});
