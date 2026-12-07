const test = require('node:test');
const assert = require('node:assert/strict');

process.env.OTP_HASH_SECRET = 'unit-test-secret-key';

const {
  normalizePhone,
  normalizePincode,
  normalizeAddress,
  normalizeEmail,
  hashOtp,
  verifyOtpHash,
  sanitizeEmailHeader,
  sanitizeCampaignHtml,
  sanitizeHttpUrl,
  escapeRegex,
  parsePagination,
  isTrustedClientOrigin
} = require('../utils/securityHelpers');
const { hasValidImageMagicBytes } = require('../middleware/upload');
const { boundedEditDistance, scoreTokenAgainstWords } = require('../utils/fuzzySearch');

test('Unit Security Helpers: phone, pincode, address & email normalization', () => {
  assert.equal(normalizePhone('+91 98765-43210').phone10, '9876543210');
  assert.equal(normalizePhone('09876543210').phone10, '9876543210');
  assert.equal(normalizePhone('1234567890').valid, false);
  assert.equal(normalizePhone('+14155552671').valid, false);
  assert.equal(normalizePhone('98765abcde').valid, false);

  assert.equal(normalizePincode('600012').valid, true);
  assert.equal(normalizePincode('000012').valid, false);
  assert.equal(normalizePincode('60001').valid, false);

  const a1 = normalizeAddress({ street: '12 Main  St ', city: 'Chennai', state: 'TN', pincode: '600012' });
  const a2 = normalizeAddress({ street: '12 main st', city: 'chennai', state: 'TN', pincode: '600012' });
  assert.equal(a1.valid, true);
  assert.equal(a1.fingerprint, a2.fingerprint);

  assert.equal(normalizeEmail('TEST@Example.com ').email, 'test@example.com');
  assert.equal(normalizeEmail('victim@x.com\r\nBcc:evil@x.com').valid, false);
});

test('Unit Security Helpers: OTP HMAC hashing, CRLF stripping, ReDoS & XSS sanitization', () => {
  const otp = '482913';
  const hashed = hashOtp(otp, 'login-otp');
  assert.notEqual(hashed, otp);
  assert.equal(hashed.length, 64);
  assert.equal(verifyOtpHash(otp, hashed, 'login-otp'), true);
  assert.equal(verifyOtpHash('000000', hashed, 'login-otp'), false);
  assert.equal(verifyOtpHash(otp, hashed, 'forgot-password'), false);

  assert.equal(sanitizeEmailHeader('Hello\r\nBcc: attacker@evil.com'), 'Hello Bcc: attacker@evil.com');

  const dirtyHtml = '<p>Sale!</p><script>alert(1)</script><sc<script>ript>alert(1)</script><img src=x/onerror=alert(2)><a href="jav&#x61;script:alert(3)">click</a><div style="width:expression(alert(4))">x</div>';
  const cleanHtml = sanitizeCampaignHtml(dirtyHtml);
  assert.equal(cleanHtml.toLowerCase().includes('<script'), false);
  assert.equal(cleanHtml.toLowerCase().includes('onerror='), false);
  assert.equal(cleanHtml.toLowerCase().includes('javascript:'), false);
  assert.equal(cleanHtml.toLowerCase().includes('expression('), false);
  assert.equal(cleanHtml.includes('<p>Sale!</p>'), true);

  assert.equal(sanitizeHttpUrl('javascript:alert(1)', { allowRelative: true }), '');
  assert.equal(sanitizeHttpUrl('https://friends-collection.vercel.app/shop'), 'https://friends-collection.vercel.app/shop');
  assert.equal(sanitizeHttpUrl('/shop', { allowRelative: true }), '/shop');

  assert.equal(escapeRegex('(.*)+$100'), '\\(\\.\\*\\)\\+\\$100');

  const p = parsePagination({ page: '-5', limit: '99999' }, { defaultLimit: 20, maxLimit: 100 });
  assert.equal(p.page, 1);
  assert.equal(p.limit, 100);

  assert.equal(isTrustedClientOrigin('https://friends-collection.vercel.app'), true);
  assert.equal(isTrustedClientOrigin('https://friends-collection-git-main-team.vercel.app'), true);
  assert.equal(isTrustedClientOrigin('http://localhost:5173'), true);
  assert.equal(isTrustedClientOrigin('https://evil-phisher.vercel.app'), false);
  assert.equal(isTrustedClientOrigin('https://attacker.com'), false);
});

test('Unit Upload Guard: validates real image magic bytes and rejects disguised files', () => {
  const fakeSvgBuffer = Buffer.from('<svg onload="alert(1)"></svg>', 'utf8');
  const exeBuffer = Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00', 'binary');
  const jpegBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

  assert.equal(hasValidImageMagicBytes(fakeSvgBuffer), false);
  assert.equal(hasValidImageMagicBytes(exeBuffer), false);
  assert.equal(hasValidImageMagicBytes(jpegBuffer), true);
  assert.equal(hasValidImageMagicBytes(pngBuffer), true);
});

test('Unit Fuzzy Search: matches typos/prefixes like umbe & umberla -> Umbrella without ReDoS', () => {
  assert.equal(boundedEditDistance('umberla', 'umbrella', 2) <= 2, true);
  assert.equal(boundedEditDistance('umrella', 'umbrella', 2), 1);
  assert.ok(scoreTokenAgainstWords('umbe', ['umbrella', 'anarkali', 'gown']) > 0);
  assert.ok(scoreTokenAgainstWords('umberla', ['umbrella', 'dress']) > 0);
  assert.ok(scoreTokenAgainstWords('kurthi', ['designer', 'kurti']) > 0);
  assert.equal(scoreTokenAgainstWords('xy', ['umbrella', 'saree']), 0);
});
