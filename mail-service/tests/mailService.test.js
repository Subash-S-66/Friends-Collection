const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const path = require('path');

const { handler } = require('../api/send');
const healthHandler = require('../api/health');

function signPayload(secret, bodyObj, { timestamp = Date.now().toString(), nonce = crypto.randomBytes(16).toString('hex') } = {}) {
  const rawBody = JSON.stringify(bodyObj);
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${nonce}.${rawBody}`).digest('hex');
  return { rawBody, timestamp, nonce, sig };
}

function invokeHandler(customProviders = null, customSecret = process.env.MAIL_RELAY_SECRET) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') return healthHandler(req, res);
      return handler(req, res, customProviders);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(r);
        })
      });
    });
  });
}

test('Mail Service Security & Failover: auth, anti-replay, CRLF guard, SMTP primary + fallback & Render relay client', async () => {
  const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.MAIL_RELAY_SECRET = SECRET;
  process.env.SMTP_USER = 'test@example.com';
  process.env.SMTP_PASS = 'test-smtp-pass';

  let primaryCalls = 0;
  let fallbackCalls = 0;
  let shouldFailPrimary = false;
  let lastMailReceived = null;

  const mockProviders = [
    {
      name: 'nodemailer-smtp',
      enabled: true,
      fn: async (mail) => {
        primaryCalls += 1;
        if (shouldFailPrimary) throw new Error('Simulated SMTP timeout');
        lastMailReceived = mail;
        return { provider: 'nodemailer-smtp', messageId: 'smtp-mock-1' };
      }
    },
    {
      name: 'brevo-fallback',
      enabled: true,
      fn: async (mail) => {
        fallbackCalls += 1;
        lastMailReceived = mail;
        return { provider: 'brevo-fallback', messageId: 'brevo-mock-2' };
      }
    }
  ];

  const srv = await invokeHandler(mockProviders);
  try {
    // 1. Health endpoint ready
    const hOk = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(hOk.status, 200);

    // 2. Method enforcement
    const badMethod = await fetch(`${srv.baseUrl}/api/send`, { method: 'GET' });
    assert.equal(badMethod.status, 405);

    // 3. Reject missing/forged signature & bearer
    const mailBody = { to: 'customer@example.com', subject: 'OTP Code', html: '<p>Hello</p>' };
    const noAuth = await fetch(`${srv.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mailBody)
    });
    assert.equal(noAuth.status, 401);

    const signed = signPayload(SECRET, mailBody);
    const badSig = await fetch(`${srv.baseUrl}/api/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SECRET}`,
        'X-Mail-Timestamp': signed.timestamp,
        'X-Mail-Nonce': signed.nonce,
        'X-Mail-Signature': 'deadbeef'
      },
      body: signed.rawBody
    });
    assert.equal(badSig.status, 401);

    // 4. Reject expired timestamp (> 60s old)
    const oldSigned = signPayload(SECRET, mailBody, { timestamp: String(Date.now() - 120_000) });
    const expiredRes = await fetch(`${srv.baseUrl}/api/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SECRET}`,
        'X-Mail-Timestamp': oldSigned.timestamp,
        'X-Mail-Nonce': oldSigned.nonce,
        'X-Mail-Signature': oldSigned.sig
      },
      body: oldSigned.rawBody
    });
    assert.equal(expiredRes.status, 401);

    // 5. Valid signed request succeeds via Nodemailer SMTP primary & strips CRLF injection
    const injectedBody = {
      to: 'customer@example.com',
      subject: 'Order Confirmed\r\nBcc: attacker@evil.com',
      html: '<p>Confirmed!</p>'
    };
    const validSigned = signPayload(SECRET, injectedBody);
    const okRes = await fetch(`${srv.baseUrl}/api/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SECRET}`,
        'X-Mail-Timestamp': validSigned.timestamp,
        'X-Mail-Nonce': validSigned.nonce,
        'X-Mail-Signature': validSigned.sig
      },
      body: validSigned.rawBody
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.provider, 'nodemailer-smtp');
    assert.equal(lastMailReceived.subject, 'Order Confirmed Bcc: attacker@evil.com');

    // 6. Replay attack with same nonce & signature is rejected (409)
    const replayRes = await fetch(`${srv.baseUrl}/api/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SECRET}`,
        'X-Mail-Timestamp': validSigned.timestamp,
        'X-Mail-Nonce': validSigned.nonce,
        'X-Mail-Signature': validSigned.sig
      },
      body: validSigned.rawBody
    });
    assert.equal(replayRes.status, 409);

    // 7. Automatic fallback: when primary Nodemailer fails, falls over cleanly to Brevo fallback
    shouldFailPrimary = true;
    const { sendViaMailRelay } = require(path.resolve(__dirname, '../../server/utils/emailService'));
    process.env.MAIL_RELAY_URL = `${srv.baseUrl}/api/send`;
    const relayResult = await sendViaMailRelay({
      to: 'buyer@example.com',
      subject: 'Order Dispatch',
      html: '<p>Dispatched</p>'
    });
    assert.equal(relayResult.provider, 'brevo-fallback');
    assert.equal(fallbackCalls, 1);
    assert.ok(primaryCalls >= 2);
  } finally {
    await srv.close();
  }
});
