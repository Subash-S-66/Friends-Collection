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

test('Unit Upload Guard: validates real image magic bytes, auto-converts AVIF/TIFF & rejects disguised files', async () => {
  const sharp = require('sharp');
  const { validateUploadedImages } = require('../middleware/upload');

  const fakeSvgBuffer = Buffer.from('<svg onload="alert(1)"></svg>', 'utf8');
  const exeBuffer = Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00', 'binary');
  const jpegBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const heicMagicHeader = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

  assert.equal(hasValidImageMagicBytes(fakeSvgBuffer), false);
  assert.equal(hasValidImageMagicBytes(exeBuffer), false);
  assert.equal(hasValidImageMagicBytes(jpegBuffer), true);
  assert.equal(hasValidImageMagicBytes(pngBuffer), true);
  assert.equal(hasValidImageMagicBytes(heicMagicHeader), true);

  // Real AVIF & TIFF convert to WebP, while standard PNG passes through unmodified
  const realAvif = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 120, g: 20, b: 40 } }
  }).avif().toBuffer();
  const realTiff = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 120, b: 40 } }
  }).tiff().toBuffer();
  const realPng = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 40, b: 120 } }
  }).png().toBuffer();
  assert.equal(hasValidImageMagicBytes(realAvif), true);
  assert.equal(hasValidImageMagicBytes(realTiff), true);
  assert.equal(hasValidImageMagicBytes(realPng), true);

  const mockReq = {
    files: [
      { buffer: realAvif, originalname: 'photo.avif', mimetype: 'image/avif', size: realAvif.length },
      { buffer: realTiff, originalname: 'scan.tiff', mimetype: 'image/tiff', size: realTiff.length },
      { buffer: realPng, originalname: 'dress.png', mimetype: 'image/png', size: realPng.length }
    ]
  };
  let nextCalled = false;
  await validateUploadedImages(mockReq, { status: () => ({ json: () => {} }) }, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(mockReq.files[0].mimetype, 'image/webp');
  assert.equal(mockReq.files[0].originalname, 'photo.webp');
  assert.equal(mockReq.files[0].buffer.subarray(8, 12).toString('ascii'), 'WEBP');
  assert.equal(mockReq.files[1].mimetype, 'image/webp');
  assert.equal(mockReq.files[1].originalname, 'scan.webp');
  assert.equal(mockReq.files[2].mimetype, 'image/png');
  assert.equal(mockReq.files[2].originalname, 'dress.png');
  assert.equal(mockReq.files[2].buffer, realPng);
});

test('Unit Fuzzy Search: matches typos/prefixes like umbe & umberla -> Umbrella without ReDoS', () => {
  assert.equal(boundedEditDistance('umberla', 'umbrella', 2) <= 2, true);
  assert.equal(boundedEditDistance('umrella', 'umbrella', 2), 1);
  assert.ok(scoreTokenAgainstWords('umbe', ['umbrella', 'anarkali', 'gown']) > 0);
  assert.ok(scoreTokenAgainstWords('umberla', ['umbrella', 'dress']) > 0);
  assert.ok(scoreTokenAgainstWords('kurthi', ['designer', 'kurti']) > 0);
  assert.equal(scoreTokenAgainstWords('xy', ['umbrella', 'saree']), 0);
});
