const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { setupTestEnv } = require('./testHarness');
const User = require('../models/User');
const Category = require('../models/Category');
const Product = require('../models/Product');
const Order = require('../models/Order');
const VerificationToken = require('../models/VerificationToken');
const { hashOtp } = require('../utils/securityHelpers');

let ctx;
let adminToken;
let cat;
let product;
let noCodProduct;
let inactiveProduct;
let scarceProduct;

const validCustomer = (phone = '9876543210', email = 'guest.buyer@example.com') => ({
  name: 'Kavya Nair',
  phone,
  email,
  address: {
    street: '14 Temple Road, Jamalia',
    city: 'Chennai',
    state: 'Tamil Nadu',
    pincode: '600012'
  }
});

test.before(async () => {
  ctx = await setupTestEnv({ disableRateLimits: 'false' });

  const adminUser = await User.create({
    name: 'Store Admin',
    email: 'admin.test@example.com',
    password: 'AdminPassword123!',
    role: 'admin',
    isVerified: true
  });
  adminToken = jwt.sign(
    { id: adminUser._id, tokenVersion: adminUser.tokenVersion, role: 'admin' },
    process.env.JWT_SECRET,
    { expiresIn: '1d' }
  );

  cat = await Category.create({ name: 'Silk Sarees', slug: 'silk-sarees', gender: 'women', isActive: true });
  product = await Product.create({
    title: 'Kanchipuram Heritage Saree',
    slug: 'kanchipuram-heritage-saree',
    description: 'Pure woven silk',
    price: 3000,
    salePrice: 2500,
    images: ['https://example.com/saree.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 20,
    isActive: true,
    acceptCashOnDelivery: true
  });

  noCodProduct = await Product.create({
    title: 'Bridal Exclusive Lehenga',
    slug: 'bridal-exclusive-lehenga',
    description: 'Custom made',
    price: 12000,
    images: ['https://example.com/lehenga.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 10,
    isActive: true,
    acceptCashOnDelivery: false
  });

  inactiveProduct = await Product.create({
    title: 'Archived Kurta',
    slug: 'archived-kurta',
    description: 'Hidden product',
    price: 1500,
    images: ['https://example.com/kurta.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 10,
    isActive: false
  });

  scarceProduct = await Product.create({
    title: 'Last Piece Silk Gown',
    slug: 'last-piece-silk-gown',
    description: 'Single unit stock',
    price: 1800,
    images: ['https://example.com/gown.jpg'],
    category: cat._id,
    gender: 'women',
    stock: 1,
    isActive: true,
    acceptCashOnDelivery: true
  });
});

test.after(async () => {
  if (ctx) await ctx.cleanup();
});

test('Guest Checkout Validation: rejects negative/float qty, inactive items, price tampering & COD ineligibility', async () => {
  // Temporarily allow burst inside this test while testing business validation
  process.env.DISABLE_RATE_LIMITS = 'true';

  // Negative quantity
  const neg = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      items: [{ product: product._id, quantity: -2 }],
      customer: validCustomer(),
      paymentMethod: 'cod'
    }
  });
  assert.equal(neg.status, 400);

  // Fractional quantity
  const frac = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      items: [{ product: product._id, quantity: 0.5 }],
      customer: validCustomer(),
      paymentMethod: 'cod'
    }
  });
  assert.equal(frac.status, 400);

  // Inactive product
  const inact = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      items: [{ product: inactiveProduct._id, quantity: 1 }],
      customer: validCustomer(),
      paymentMethod: 'cod'
    }
  });
  assert.equal(inact.status, 400);

  // Non-COD product blocked on COD
  const noCod = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      items: [{ product: noCodProduct._id, quantity: 1 }],
      customer: validCustomer(),
      paymentMethod: 'cod'
    }
  });
  assert.equal(noCod.status, 400);

  // Max COD threshold (5 * 2500 = 12500 > 10000) blocked
  const overCod = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      items: [{ product: product._id, quantity: 5 }],
      customer: validCustomer(),
      paymentMethod: 'cod'
    }
  });
  assert.equal(overCod.status, 400);

  // Client price & shipping manipulation ignored -> server calculates 2500 + 0 shipping
  const okOrder = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      idempotencyKey: 'idem-key-valid-order-0001',
      items: [{ product: product._id, quantity: 1, price: 1 }],
      customer: validCustomer('9876543211', 'honest.guest@example.com'),
      totalAmount: 1,
      shippingCharge: 0,
      paymentMethod: 'cod'
    }
  });
  assert.equal(okOrder.status, 201);
  assert.equal(okOrder.json.totalAmount, 2500);
  assert.equal(okOrder.json.paymentStatus, 'payment_pending');

  // Same idempotency key returns original order without deducting stock twice
  const dupIdem = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      idempotencyKey: 'idem-key-valid-order-0001',
      items: [{ product: product._id, quantity: 1 }],
      customer: validCustomer('9876543211', 'honest.guest@example.com'),
      paymentMethod: 'cod'
    }
  });
  assert.equal(dupIdem.status, 200);
  assert.equal(dupIdem.json.orderId, okOrder.json.orderId);

  // Different idempotencyKey but identical items/phone/address within duplicate window -> 409 blocked
  const dupWindow = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      idempotencyKey: 'idem-key-second-click-0002',
      items: [{ product: product._id, quantity: 1 }],
      customer: validCustomer('9876543211', 'honest.guest@example.com'),
      paymentMethod: 'cod'
    }
  });
  assert.equal(dupWindow.status, 409);
  assert.equal(dupWindow.json.duplicatePrevented, true);
});

test('COD Moderation & Risk Scoring: flagged/RTO customers blocked or challenged with COD OTP', async () => {
  process.env.DISABLE_RATE_LIMITS = 'true';

  // Admin flags risky customer phone via /api/security/admin/risk-profiles
  const flagRes = await ctx.request('/api/security/admin/risk-profiles', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: {
      identifierType: 'phone',
      identifierValue: '9876500001',
      codDisabled: true,
      isFlagged: true,
      flagReason: 'Repeated refused COD parcels'
    }
  });
  assert.equal(flagRes.status, 200);

  const blockedCod = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      idempotencyKey: 'idem-flagged-phone-001',
      items: [{ product: product._id, quantity: 1 }],
      customer: validCustomer('9876500001', 'risky@example.com'),
      paymentMethod: 'cod'
    }
  });
  assert.equal(blockedCod.status, 400);
  assert.equal(blockedCod.json.codRejected, true);

  // High-value guest COD order (e.g. 3 * 2500 + guest = score 10 + 15 >= 35 or high qty) triggers COD OTP
  // Let's also verify risky flag requiring COD OTP works end-to-end
  await ctx.request('/api/security/admin/risk-profiles', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: {
      identifierType: 'phone',
      identifierValue: '9876500002',
      codDisabled: false,
      isFlagged: true,
      flagReason: 'Verify phone OTP'
    }
  });

  const challengeRes = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      idempotencyKey: 'idem-cod-otp-001',
      items: [{ product: product._id, quantity: 1 }],
      customer: validCustomer('9876500002', 'otp.guest@example.com'),
      paymentMethod: 'cod'
    }
  });
  assert.equal(challengeRes.status, 403);
  assert.equal(challengeRes.json.requiresCodOtp, true);

  // Request COD OTP and confirm
  const sendOtp = await ctx.request('/api/orders/cod-otp', {
    method: 'POST',
    body: { phone: '9876500002', email: 'otp.guest@example.com', name: 'Guest' }
  });
  assert.equal(sendOtp.status, 200);

  const otpRec = await VerificationToken.findOne({ email: 'cod:9876500002', type: 'cod-verify' });
  otpRec.token = hashOtp('123789', 'cod-verify');
  await otpRec.save();

  const verifiedCod = await ctx.request('/api/orders', {
    method: 'POST',
    body: {
      idempotencyKey: 'idem-cod-otp-002',
      codOtp: '123789',
      items: [{ product: product._id, quantity: 1 }],
      customer: validCustomer('9876500002', 'otp.guest@example.com'),
      paymentMethod: 'cod'
    }
  });
  assert.equal(verifiedCod.status, 201);
  assert.equal(verifiedCod.json.codVerification.otpVerified, true);
});

test('Inventory Concurrency Race & Customer Cancel: 5 simultaneous COD orders for 1 stock -> strictly 1 succeeds', async () => {
  process.env.DISABLE_RATE_LIMITS = 'true';

  const attempts = [1, 2, 3, 4, 5].map((idx) =>
    ctx.request('/api/orders', {
      method: 'POST',
      body: {
        idempotencyKey: `race-key-${idx}-0001`,
        items: [{ product: scarceProduct._id, quantity: 1 }],
        customer: validCustomer(`987654100${idx}`, `racer${idx}@example.com`),
        paymentMethod: 'cod'
      }
    })
  );

  const results = await Promise.all(attempts);
  const created = results.filter((r) => r.status === 201);
  const rejected = results.filter((r) => [400, 409, 429].includes(r.status));

  assert.equal(created.length, 1);
  assert.equal(rejected.length, 4);

  const dbProd = await Product.findById(scarceProduct._id);
  assert.equal(dbProd.stock, 0);

  // Concurrent double cancellation restores stock strictly ONCE
  const wonOrderId = created[0].json.orderId;
  const wonPhone = created[0].json.customer.phone;
  const cancelReqs = await Promise.all([
    ctx.request(`/api/orders/${wonOrderId}/cancel`, { method: 'POST', body: { phone: wonPhone } }),
    ctx.request(`/api/orders/${wonOrderId}/cancel`, { method: 'POST', body: { phone: wonPhone } })
  ]);
  assert.ok(cancelReqs.some((r) => r.status === 200));

  const restoredProd = await Product.findById(scarceProduct._id);
  assert.equal(restoredProd.stock, 1);
});

test('Abuse Simulation: 120 rapid automated fake COD attempts are rate-limited / blocked', async () => {
  process.env.DISABLE_RATE_LIMITS = 'false';

  const responses = [];
  for (let i = 0; i < 120; i++) {
    const res = await ctx.request('/api/orders', {
      method: 'POST',
      body: {
        idempotencyKey: `bot-flood-${i}-${Date.now()}`,
        items: [{ product: product._id, quantity: 1 }],
        customer: validCustomer(`989898${String(1000 + (i % 5))}`, `bot${i}@example.com`),
        paymentMethod: 'cod'
      }
    });
    responses.push(res.status);
  }

  const succeededCount = responses.filter((s) => s === 201).length;
  const blockedCount = responses.filter((s) => s === 429 || s === 409 || s === 400 || s === 403).length;
  assert.ok(succeededCount <= 15, `Expected burst COD orders capped, got ${succeededCount}`);
  assert.equal(succeededCount + blockedCount, 120);
  process.env.DISABLE_RATE_LIMITS = 'true';
});
