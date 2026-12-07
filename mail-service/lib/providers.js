const nodemailer = require('nodemailer');
const { extractEmail } = require('./security');

let cachedTransporter = null;

function getSmtpUser() {
  return process.env.SMTP_USER || process.env.ADMIN_EMAIL || '';
}

function getSmtpTransporter() {
  if (cachedTransporter) return cachedTransporter;
  const user = getSmtpUser();
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) return null;

  cachedTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT) || 465,
    secure: process.env.SMTP_SECURE !== 'false',
    auth: { user, pass },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 6000,
    greetingTimeout: 5000,
    socketTimeout: 12000
  });
  return cachedTransporter;
}

async function sendViaSmtp(mail) {
  const transporter = getSmtpTransporter();
  if (!transporter) {
    throw new Error('SMTP credentials not configured');
  }
  const smtpUser = getSmtpUser();
  const from =
    mail.from ||
    process.env.EMAIL_FROM ||
    `"${process.env.BUSINESS_NAME || 'Friends Collections'}" <${smtpUser}>`;
  const info = await transporter.sendMail({
    from,
    to: mail.to,
    replyTo: mail.replyTo,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    attachments: mail.attachments
  });
  return { provider: 'nodemailer-smtp', messageId: info?.messageId || `smtp-${Date.now()}` };
}

async function sendViaBrevo(mail) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new Error('BREVO_API_KEY not configured');

  const senderEmail = process.env.SMTP_USER || process.env.ADMIN_EMAIL || 'friends.collection06@gmail.com';
  const senderName = process.env.BUSINESS_NAME || 'Friends Collections';
  const toList = String(mail.to)
    .split(',')
    .map((e) => extractEmail(e))
    .filter(Boolean)
    .map((email) => ({ email }));

  const payload = {
    sender: { name: senderName, email: senderEmail },
    to: toList,
    subject: mail.subject,
    ...(mail.html ? { htmlContent: mail.html } : {}),
    ...(mail.text ? { textContent: mail.text } : {})
  };

  if (mail.replyTo) {
    const match = String(mail.replyTo).match(/<([^<>]+)>/);
    payload.replyTo = { email: (match ? match[1] : mail.replyTo).trim() };
  }

  if (Array.isArray(mail.attachments) && mail.attachments.length > 0) {
    payload.attachment = mail.attachments.map((att) => ({
      name: att.filename,
      content: Buffer.isBuffer(att.content) ? att.content.toString('base64') : String(att.content)
    }));
  }

  const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'api-key': apiKey,
      'content-type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000)
  });

  if (!resp.ok) {
    throw new Error(`Brevo HTTP ${resp.status}`);
  }
  const data = await resp.json();
  return { provider: 'brevo-fallback', messageId: data.messageId || `brevo-${Date.now()}` };
}

async function sendViaResend(mail) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY not configured');

  const payload = {
    from: process.env.EMAIL_FROM || 'Friends Collections <onboarding@resend.dev>',
    to: String(mail.to).split(',').map((e) => e.trim()),
    subject: mail.subject,
    ...(mail.html ? { html: mail.html } : {}),
    ...(mail.text ? { text: mail.text } : {}),
    ...(mail.replyTo ? { reply_to: mail.replyTo } : {})
  };

  if (Array.isArray(mail.attachments) && mail.attachments.length > 0) {
    payload.attachments = mail.attachments.map((att) => ({
      filename: att.filename,
      content: Buffer.isBuffer(att.content) ? att.content.toString('base64') : String(att.content)
    }));
  }

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000)
  });

  if (!resp.ok) {
    throw new Error(`Resend HTTP ${resp.status}`);
  }
  const data = await resp.json();
  return { provider: 'resend-fallback', messageId: data.id || `resend-${Date.now()}` };
}

/**
 * Dispatches mail via Nodemailer SMTP first (on Vercel), falling back automatically
 * to Brevo HTTP API and Resend HTTP API on failure.
 */
async function dispatchMailWithFallback(mail, customProviders = null) {
  const errors = [];
  const providers = customProviders || [
    { name: 'nodemailer-smtp', enabled: Boolean(process.env.SMTP_PASS), fn: sendViaSmtp },
    { name: 'brevo-fallback', enabled: Boolean(process.env.BREVO_API_KEY), fn: sendViaBrevo },
    { name: 'resend-fallback', enabled: Boolean(process.env.RESEND_API_KEY), fn: sendViaResend }
  ];

  for (const p of providers) {
    if (!p.enabled) continue;
    try {
      const result = await p.fn(mail);
      return result;
    } catch (err) {
      errors.push(`${p.name}: ${err.message}`);
    }
  }

  if (errors.length === 0) {
    throw new Error('No email provider configured on mail-service.');
  }
  throw new Error(`All mail providers failed (${errors.join(' | ')})`);
}

module.exports = {
  dispatchMailWithFallback,
  sendViaSmtp,
  sendViaBrevo,
  sendViaResend
};
