const { sendJson } = require('../lib/security');

module.exports = (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  const hasSecret = Boolean(process.env.MAIL_RELAY_SECRET && process.env.MAIL_RELAY_SECRET.length >= 32);
  const hasProvider = Boolean(
    process.env.SMTP_PASS || process.env.BREVO_API_KEY || process.env.RESEND_API_KEY
  );
  sendJson(res, hasSecret && hasProvider ? 200 : 503, {
    status: hasSecret && hasProvider ? 'ok' : 'misconfigured',
    service: 'friends-collections-mail-service',
    ready: hasSecret && hasProvider
  });
};
