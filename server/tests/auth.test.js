const test = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv } = require('./testHarness');
const User = require('../models/User');
const VerificationToken = require('../models/VerificationToken');
const { hashOtp } = require('../utils/securityHelpers');

let ctx;

test.before(async () => {
  ctx = await setupTestEnv({ disableRateLimits: 'true' });
});

test.after(async () => {
  if (ctx) await ctx.cleanup();
});

test('Auth & OTP Security: hashed OTPs, cooldown, attempt lock, non-enumeration & RBAC', async () => {
  const email = 'shopper.auth@example.com';

  // 1. Register user
  const reg1 = await ctx.request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Shopper One', email, password: 'Password123!' }
  });
  assert.equal(reg1.status, 200);
  assert.equal(reg1.json.debugCode, undefined);

  // OTP stored hashed in DB, not raw 6 digits
  const tokenDoc = await VerificationToken.findOne({ email, type: 'verify-email' });
  assert.ok(tokenDoc);
  assert.equal(tokenDoc.token.length, 64);

  // 2. Resend cooldown (60s) enforced immediately
  const resendEarly = await ctx.request('/api/auth/resend-verification', {
    method: 'POST',
    body: { email }
  });
  assert.equal(resendEarly.status, 429);

  // 3. Brute force verification locks challenge after 5 failed attempts
  const knownOtp = '654321';
  tokenDoc.token = hashOtp(knownOtp, 'verify-email');
  await tokenDoc.save();

  for (let i = 0; i < 5; i++) {
    const badVerify = await ctx.request('/api/auth/verify-email-token', {
      method: 'POST',
      body: { email, token: '000000' }
    });
    assert.equal(badVerify.status, 400);
  }
  // 6th attempt even with real OTP fails because token was invalidated
  const lockedVerify = await ctx.request('/api/auth/verify-email-token', {
    method: 'POST',
    body: { email, token: knownOtp }
  });
  assert.equal(lockedVerify.status, 400);

  // Mark user verified to test login & non-enumeration
  await User.updateOne({ email }, { $set: { isVerified: true } });

  // 4. Registration on existing verified email returns generic 200 without overwriting password
  const regDup = await ctx.request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Attacker', email, password: 'NewAttackerPassword123!' }
  });
  assert.equal(regDup.status, 200);

  // Attacker password must NOT work
  const attackerLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'NewAttackerPassword123!' }
  });
  assert.equal(attackerLogin.status, 401);

  // 5. Forgot password non-enumeration for unknown email vs known email
  const fpUnknown = await ctx.request('/api/auth/forgot-password-request', {
    method: 'POST',
    body: { email: 'nonexistent.user@example.com' }
  });
  assert.equal(fpUnknown.status, 200);
  assert.equal(fpUnknown.json.success, true);

  // 6. Account brute-force lockout after 5 bad logins
  for (let i = 0; i < 4; i++) {
    const failRes = await ctx.request('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'WrongPassword!' }
    });
    assert.equal(failRes.status, 401);
  }
  const lockedLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'Password123!' }
  });
  assert.equal(lockedLogin.status, 429);

  // Clear lock and log in legitimately
  await User.updateOne({ email }, { $set: { failedLoginAttempts: 0, lockUntil: null } });
  const goodLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'Password123!' }
  });
  assert.equal(goodLogin.status, 200);
  const shopperJwt = goodLogin.json.token;

  // 7. Password reset bumps tokenVersion so old JWT is immediately revoked
  const fpReq = await ctx.request('/api/auth/forgot-password-request', {
    method: 'POST',
    body: { email }
  });
  assert.equal(fpReq.status, 200);
  const resetDoc = await VerificationToken.findOne({ email, type: 'forgot-password' });
  resetDoc.token = hashOtp('778899', 'forgot-password');
  await resetDoc.save();

  const fpVer = await ctx.request('/api/auth/forgot-password-verify', {
    method: 'POST',
    body: { email, token: '778899', newPassword: 'FreshPassword99!' }
  });
  assert.equal(fpVer.status, 200);

  const staleMe = await ctx.request('/api/auth/me', {
    headers: { Authorization: `Bearer ${shopperJwt}` }
  });
  assert.equal(staleMe.status, 401);

  // 8. Admin endpoints reject regular users (403) and unauthenticated requests (401)
  const freshJwt = fpVer.json.token;
  const adminOrdersUnauth = await ctx.request('/api/orders/admin/all');
  assert.equal(adminOrdersUnauth.status, 401);

  const adminOrdersUser = await ctx.request('/api/orders/admin/all', {
    headers: { Authorization: `Bearer ${freshJwt}` }
  });
  assert.equal(adminOrdersUser.status, 403);

  // 9. Admin login works with BOTH dotted Gmail address (dots preserved!) and 'admin' username
  await User.create({
    name: 'Admin Dotted',
    email: 'friends.testadmin06@gmail.com',
    password: 'AdminLoginPass!2026',
    role: 'admin',
    isVerified: true
  });
  const dottedLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'friends.testadmin06@gmail.com', password: 'AdminLoginPass!2026' }
  });
  assert.equal(dottedLogin.status, 200);
  assert.equal(dottedLogin.json.user.role, 'admin');

  const usernameLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin', password: 'AdminLoginPass!2026' }
  });
  assert.equal(usernameLogin.status, 200);
  assert.equal(usernameLogin.json.user.role, 'admin');

  // 10. Google OAuth fails closed when GOOGLE_CLIENT_ID is unset or placeholder
  const prevGoogleId = process.env.GOOGLE_CLIENT_ID;
  const prevViteGoogleId = process.env.VITE_GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.VITE_GOOGLE_CLIENT_ID;
  const googleFailRes = await ctx.request('/api/auth/google', {
    method: 'POST',
    body: { accessToken: 'fake-token' }
  });
  assert.equal(googleFailRes.status, 503);
  process.env.GOOGLE_CLIENT_ID = 'your_google_client_id_here';
  const googlePlaceholderRes = await ctx.request('/api/auth/google', {
    method: 'POST',
    body: { accessToken: 'fake-token' }
  });
  assert.equal(googlePlaceholderRes.status, 503);
  if (prevGoogleId !== undefined) process.env.GOOGLE_CLIENT_ID = prevGoogleId;
  else delete process.env.GOOGLE_CLIENT_ID;
  if (prevViteGoogleId !== undefined) process.env.VITE_GOOGLE_CLIENT_ID = prevViteGoogleId;
});
