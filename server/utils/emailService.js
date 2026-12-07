const crypto = require('crypto');
const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');

let transporter = null;

/**
 * Signed HTTPS relay to the dedicated Vercel mail-service (handles Nodemailer SMTP + fallback outside Render).
 */
const sendViaMailRelay = async ({ from, to, replyTo, subject, html, text, attachments }) => {
  const rawUrl = (process.env.MAIL_RELAY_URL || '').trim();
  const secret = (process.env.MAIL_RELAY_SECRET || '').trim();
  if (!rawUrl || !secret) {
    throw new Error('MAIL_RELAY_URL or MAIL_RELAY_SECRET is not configured');
  }

  let parsedUrl;
  try {
    const cleanBase = rawUrl.replace(/\/+$/, '');
    const targetUrl = cleanBase.endsWith('/api/send') ? cleanBase : `${cleanBase}/api/send`;
    parsedUrl = new URL(targetUrl);
  } catch {
    throw new Error('Invalid MAIL_RELAY_URL');
  }

  const isLocal = parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost';
  if (parsedUrl.protocol !== 'https:' && !isLocal) {
    throw new Error('MAIL_RELAY_URL must use HTTPS');
  }

  const normalizedAttachments = Array.isArray(attachments)
    ? attachments
        .map((att) => {
          let contentBase64 = '';
          if (att.content) {
            contentBase64 = Buffer.isBuffer(att.content)
              ? att.content.toString('base64')
              : Buffer.from(att.content).toString('base64');
          } else if (att.path && fs.existsSync(att.path)) {
            contentBase64 = fs.readFileSync(att.path).toString('base64');
          }
          return contentBase64
            ? {
                filename: att.filename || 'attachment',
                contentBase64,
                ...(att.contentType ? { contentType: att.contentType } : {})
              }
            : null;
        })
        .filter(Boolean)
    : [];

  const bodyStr = JSON.stringify({
    from,
    to,
    ...(replyTo ? { replyTo } : {}),
    subject,
    ...(html ? { html } : {}),
    ...(text ? { text } : {}),
    ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {})
  });

  const timestamp = Date.now().toString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${nonce}.${bodyStr}`)
    .digest('hex');

  const response = await fetch(parsedUrl.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secret}`,
      'X-Mail-Timestamp': timestamp,
      'X-Mail-Nonce': nonce,
      'X-Mail-Signature': signature
    },
    body: bodyStr,
    signal: AbortSignal.timeout(18000)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Mail relay error (${response.status}): ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  console.log(`✅ [Email Service] Successfully sent via Vercel Mail Relay (${data.provider || 'relay'}):`, data.messageId);
  return { messageId: data.messageId || `relay-${Date.now()}`, provider: data.provider || 'vercel-mail-relay' };
};

// HTTP-based Email Sender via Brevo REST API (HTTPS Port 443 - 100% reliable on Render Free Tier)
const sendViaBrevo = async ({ from, to, replyTo, subject, html, text, attachments }) => {
  const apiKey = process.env.BREVO_API_KEY;
  const senderEmail = process.env.SMTP_USER || process.env.ADMIN_EMAIL || 'friends.collection06@gmail.com';
  const senderName = process.env.BUSINESS_NAME || 'Friends Collections';

  const toList = Array.isArray(to)
    ? to.map((e) => (typeof e === 'string' ? { email: e.trim() } : e))
    : (typeof to === 'string' && to.includes(',')
      ? to.split(',').map((e) => ({ email: e.trim() }))
      : [{ email: typeof to === 'string' ? to.trim() : to }]);

  const payload = {
    sender: { name: senderName, email: senderEmail },
    to: toList,
    subject,
    htmlContent: html,
    ...(text ? { textContent: text } : {})
  };

  if (replyTo) {
    if (typeof replyTo === 'string') {
      const match = replyTo.match(/(?:(.*)<)?([^<>]+)>/);
      if (match) {
        payload.replyTo = { name: (match[1] || '').trim() || senderName, email: match[2].trim() };
      } else {
        payload.replyTo = { email: replyTo.trim() };
      }
    } else if (typeof replyTo === 'object' && replyTo.email) {
      payload.replyTo = replyTo;
    }
  }

  if (attachments && attachments.length > 0) {
    payload.attachment = attachments
      .map((att) => {
        let contentBase64 = '';
        if (att.content) {
          contentBase64 = Buffer.isBuffer(att.content)
            ? att.content.toString('base64')
            : Buffer.from(att.content).toString('base64');
        } else if (att.path && fs.existsSync(att.path)) {
          contentBase64 = fs.readFileSync(att.path).toString('base64');
        }
        return {
          name: att.filename || 'attachment',
          content: contentBase64
        };
      })
      .filter((a) => a.content);
  }

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'api-key': apiKey,
      'content-type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Brevo HTTP API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  console.log('✅ [Email Service] Successfully sent via Brevo HTTP API:', data.messageId);
  return { messageId: data.messageId || 'brevo-' + Date.now() };
};

// HTTP-based Email Sender via Resend REST API (HTTPS Port 443 - 100% reliable on Render Free Tier)
const sendViaResend = async ({ from, to, replyTo, subject, html, text, attachments }) => {
  const apiKey = process.env.RESEND_API_KEY;
  const fromAddress = process.env.EMAIL_FROM || 'Friends Collections <onboarding@resend.dev>';
  const toList = Array.isArray(to)
    ? to
    : (typeof to === 'string' && to.includes(',')
      ? to.split(',').map((e) => e.trim())
      : [to]);

  const payload = {
    from: fromAddress,
    to: toList,
    subject,
    html,
    ...(text ? { text } : {}),
    ...(replyTo ? { reply_to: replyTo } : {})
  };

  if (attachments && attachments.length > 0) {
    payload.attachments = attachments
      .map((att) => {
        let contentBase64 = '';
        if (att.content) {
          contentBase64 = Buffer.isBuffer(att.content)
            ? att.content.toString('base64')
            : Buffer.from(att.content).toString('base64');
        } else if (att.path && fs.existsSync(att.path)) {
          contentBase64 = fs.readFileSync(att.path).toString('base64');
        }
        return {
          filename: att.filename || 'attachment',
          content: contentBase64
        };
      })
      .filter((a) => a.content);
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Resend HTTP API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  console.log('✅ [Email Service] Successfully sent via Resend HTTP API:', data.id);
  return { messageId: data.id || 'resend-' + Date.now() };
};

let smtpTransporter = null;
const getSmtpTransporter = () => {
  if (smtpTransporter) return smtpTransporter;
  const smtpUser = process.env.SMTP_USER || process.env.ADMIN_EMAIL || 'friends.collection06@gmail.com';
  const smtpPass = process.env.SMTP_PASS;

  if (smtpPass) {
    smtpTransporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT) || 465,
      secure: process.env.SMTP_SECURE !== 'false',
      auth: {
        user: smtpUser,
        pass: smtpPass
      },
      connectionTimeout: 8000,
      greetingTimeout: 6000,
      socketTimeout: 10000
    });
  }
  return smtpTransporter;
};

const securityConfig = require('../config/securityConfig');
const { sanitizeEmailHeader, sanitizeCampaignHtml, sanitizeHttpUrl, escapeHtml } = require('./securityHelpers');

const emailQuotaState = {
  dayKey: '',
  dailyCount: 0,
  recipientWindow: new Map()
};

const enforceEmailQuotas = (recipients) => {
  const today = new Date().toISOString().slice(0, 10);
  if (emailQuotaState.dayKey !== today) {
    emailQuotaState.dayKey = today;
    emailQuotaState.dailyCount = 0;
    emailQuotaState.recipientWindow.clear();
  }
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;
  // Keep in-memory recipientWindow bounded
  if (emailQuotaState.recipientWindow.size > 10000) {
    for (const [k, hist] of emailQuotaState.recipientWindow.entries()) {
      if (!Array.isArray(hist) || hist.every((ts) => ts <= hourAgo)) {
        emailQuotaState.recipientWindow.delete(k);
      }
    }
    if (emailQuotaState.recipientWindow.size > 10000) {
      const oldestKey = emailQuotaState.recipientWindow.keys().next().value;
      if (oldestKey) emailQuotaState.recipientWindow.delete(oldestKey);
    }
  }
  const list = Array.isArray(recipients) ? recipients : [recipients];
  if (emailQuotaState.dailyCount + list.length > securityConfig.email.dailyGlobalQuota) {
    throw new Error('Global daily email sending quota reached. Please try again later.');
  }
  for (const r of list) {
    const cleanRecipient = sanitizeEmailHeader(r).toLowerCase();
    const emailAddr = cleanRecipient.replace(/^.*<([^>]+)>$/, '$1').trim();
    if (emailAddr) {
      const history = (emailQuotaState.recipientWindow.get(emailAddr) || []).filter((ts) => ts > hourAgo);
      if (history.length >= securityConfig.email.perRecipientHourlyLimit) {
        throw new Error('Hourly email limit reached for this recipient. Please wait before trying again.');
      }
      history.push(now);
      emailQuotaState.recipientWindow.set(emailAddr, history);
    }
  }
  emailQuotaState.dailyCount += list.length;
};

// Initialize or get the transporter with automatic multi-provider failover
const getTransporter = async () => {
  if (transporter) return transporter;

  transporter = {
    sendMail: async (rawOptions) => {
      const rawRecipients = Array.isArray(rawOptions.to)
        ? rawOptions.to
        : String(rawOptions.to || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

      const cleanRecipients = rawRecipients.map((addr) => sanitizeEmailHeader(addr)).filter(Boolean);
      const validatedRecipients = cleanRecipients.map((addr) => addr.replace(/^.*<([^>]+)>$/, '$1').trim());
      if (
        validatedRecipients.length === 0 ||
        !validatedRecipients.every((e) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e))
      ) {
        throw new Error('Invalid email recipient address.');
      }

      const options = {
        ...rawOptions,
        from: rawOptions.from ? sanitizeEmailHeader(rawOptions.from) : rawOptions.from,
        to: cleanRecipients.join(', '),
        replyTo: rawOptions.replyTo ? sanitizeEmailHeader(rawOptions.replyTo) : undefined,
        subject: sanitizeEmailHeader(rawOptions.subject)
      };

      enforceEmailQuotas(validatedRecipients);

      if (process.env.NODE_ENV === 'test' || process.env.DISABLE_OUTBOUND_EMAIL === 'true') {
        return { messageId: `mock-${Date.now()}`, accepted: validatedRecipients };
      }

      let lastError = null;

      // 1. Primary on Render: Dedicated signed Vercel Mail Service (runs Nodemailer SMTP + fallback)
      if (process.env.MAIL_RELAY_URL && process.env.MAIL_RELAY_SECRET) {
        try {
          return await sendViaMailRelay(options);
        } catch (relayErr) {
          console.warn('⚠️ [Email Service] Vercel Mail Relay failed, failing over to fallback platforms:', relayErr.message);
          lastError = relayErr;
        }
      }

      // 2. Fallback Platform #1: Brevo HTTP API
      if (process.env.BREVO_API_KEY) {
        try {
          return await sendViaBrevo(options);
        } catch (brevoErr) {
          console.warn('⚠️ [Email Service] Brevo dispatch failed, attempting failover:', brevoErr.message);
          lastError = brevoErr;
        }
      }

      // 3. Fallback Platform #2: Resend HTTP API
      if (process.env.RESEND_API_KEY) {
        try {
          return await sendViaResend(options);
        } catch (resendErr) {
          console.warn('⚠️ [Email Service] Resend dispatch failed, attempting failover:', resendErr.message);
          lastError = resendErr;
        }
      }

      // 4. Direct Nodemailer SMTP (when host permits outbound SMTP ports)
      const smtp = getSmtpTransporter();
      if (smtp) {
        try {
          const info = await smtp.sendMail(options);
          console.log('✅ [Email Service] Successfully sent via Gmail SMTP:', info?.messageId);
          return info;
        } catch (smtpErr) {
          console.error('❌ [Email Service] SMTP dispatch error:', smtpErr.message);
          lastError = smtpErr;
        }
      }

      // 5. Dev-only stub if no provider configured (never silent stub in production)
      const hasAnyProvider = Boolean(
        (process.env.MAIL_RELAY_URL && process.env.MAIL_RELAY_SECRET) ||
        process.env.SMTP_PASS ||
        process.env.BREVO_API_KEY ||
        process.env.RESEND_API_KEY
      );
      if (!hasAnyProvider && process.env.NODE_ENV !== 'production') {
        console.log('\n================== [EMAIL STUB] ==================');
        console.log(`To: ${Array.isArray(options.to) ? options.to.join(', ') : options.to}`);
        console.log(`Subject: ${options.subject}`);
        console.log('==================================================\n');
        return { messageId: 'stub-' + Date.now() };
      }

      throw lastError || new Error('No working email transporter available');
    }
  };

  return transporter;
};

// High-resolution public CDN logo URL for emails (works across all email clients without CID attachment issues)
const EMAIL_LOGO_URL =
  process.env.EMAIL_LOGO_URL ||
  'https://res.cloudinary.com/l5eruxi4/image/upload/w_200,f_auto,q_auto/v1792556054/friends_collections/logo.png';

// HTML Entity Sanitizer imported from ./securityHelpers (reused across templates)

// Return empty array because logo is served via HTTPS CDN, preventing 1.7MB file attachments on emails
const getLogoAttachment = () => [];

// Default support help desk email and replyTo configuration
const DEFAULT_SUPPORT_EMAIL = 'friends.collection.support@gmail.com';
const getSupportEmail = () => process.env.SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL;
const getSupportReplyTo = () => process.env.SUPPORT_REPLY_TO || `"Friends Collections Support" <${getSupportEmail()}>`;

// Royal HTML Email Base Template
const wrapInFriendsTheme = ({ title, preheader, contentHtml }) => {
  const currentYear = new Date().getFullYear();
  const clientUrl = process.env.CLIENT_URL || 'https://friends-collection.vercel.app';
  const supportEmail = getSupportEmail();

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title || 'Friends Collections')}</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      background-color: #F8F5F0;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      color: #2D2522;
      -webkit-font-smoothing: antialiased;
    }
    .wrapper {
      width: 100%;
      table-layout: fixed;
      background-color: #F8F5F0;
      padding: 30px 10px;
    }
    .main-card {
      max-width: 580px;
      margin: 0 auto;
      background-color: #FFFFFF;
      border-radius: 24px;
      overflow: hidden;
      box-shadow: 0 10px 30px rgba(74, 14, 23, 0.08);
      border: 1px solid #EEDCD0;
    }
    .header-banner {
      background: linear-gradient(135deg, #4A0E17 0%, #30080E 100%);
      padding: 34px 20px 26px;
      text-align: center;
      position: relative;
    }
    .logo-container {
      width: 86px;
      height: 86px;
      margin: 0 auto;
      border-radius: 50%;
      border: 2px solid #D4AF37;
      background-color: #4A0E17;
      display: inline-block;
      box-sizing: border-box;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
      overflow: hidden;
    }
    .logo-img {
      width: 86px;
      height: 86px;
      max-width: 86px;
      border-radius: 50%;
      object-fit: cover;
      display: block;
      margin: 0 auto;
      border: 0;
      outline: none;
    }
    .brand-title {
      font-family: Georgia, 'Playfair Display', serif;
      font-size: 24px;
      color: #FFFFFF;
      margin: 14px 0 2px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      font-weight: 700;
    }
    .brand-tagline {
      color: #E2BFB3;
      font-size: 11px;
      letter-spacing: 0.25em;
      text-transform: uppercase;
      margin: 0;
      font-weight: 500;
    }
    .ornament {
      color: #D4AF37;
      font-size: 12px;
      letter-spacing: 6px;
      margin-top: 8px;
    }
    .content-body {
      padding: 36px 32px 32px;
      text-align: left;
    }
    .content-title {
      font-family: Georgia, 'Playfair Display', serif;
      font-size: 22px;
      color: #3B0A11;
      margin: 0 0 14px;
      font-weight: 700;
      text-align: center;
    }
    .content-text {
      font-size: 14px;
      line-height: 1.65;
      color: #4A4543;
      margin: 0 0 20px;
    }
    .token-box {
      background: linear-gradient(180deg, #FDF9F5 0%, #F5EDE4 100%);
      border: 2px dashed #C88A65;
      border-radius: 18px;
      padding: 22px;
      text-align: center;
      margin: 24px 0;
    }
    .token-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.2em;
      color: #8C5338;
      font-weight: 700;
      margin-bottom: 8px;
    }
    .token-digits {
      font-family: 'Courier New', Courier, monospace;
      font-size: 38px;
      letter-spacing: 10px;
      color: #4A0E17;
      font-weight: 900;
      margin: 0;
      padding-left: 10px;
    }
    .token-expires {
      font-size: 11px;
      color: #947E73;
      margin-top: 8px;
    }
    .product-box {
      background: #FAF7F2;
      border: 1px solid #EEDCD0;
      border-radius: 16px;
      padding: 16px;
      margin: 20px 0;
      display: table;
      width: 100%;
      box-sizing: border-box;
    }
    .cta-btn {
      display: inline-block;
      background: linear-gradient(135deg, #4A0E17 0%, #681824 100%);
      color: #FFFFFF !important;
      text-decoration: none;
      padding: 14px 34px;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      border-radius: 9999px;
      box-shadow: 0 6px 16px rgba(74, 14, 23, 0.25);
      border: 1px solid #D4AF37;
      margin: 10px 0;
    }
    .footer {
      background-color: #FAF6F0;
      border-top: 1px solid #EEDCD0;
      padding: 24px 30px;
      text-align: center;
      font-size: 11px;
      color: #8C827A;
      line-height: 1.6;
    }
    .footer a {
      color: #4A0E17;
      text-decoration: none;
      font-weight: 600;
    }
  </style>
</head>
<body>
  <div style="display:none;font-size:1px;color:#333;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;">
    ${escapeHtml(preheader || 'Friends Collections - Luxury Ethnic & Contemporary Wear')}
  </div>
  <table class="wrapper" role="presentation" cellpadding="0" cellspacing="0">
    <tr>
      <td align="center">
        <div class="main-card">
          <!-- Royal Header -->
          <div class="header-banner" style="background: linear-gradient(135deg, #4A0E17 0%, #30080E 100%); padding: 34px 20px 26px; text-align: center;">
            <div class="logo-container" style="width: 86px; height: 86px; margin: 0 auto; border-radius: 50%; border: 2px solid #D4AF37; box-shadow: 0 4px 16px rgba(0,0,0,0.4); background-color: #4A0E17; overflow: hidden; display: inline-block;">
              <a href="${clientUrl}" target="_blank" style="text-decoration: none; display: block;">
                <img
                  src="${EMAIL_LOGO_URL}"
                  alt="Friends Collections"
                  width="86"
                  height="86"
                  class="logo-img"
                  style="width: 86px; height: 86px; max-width: 86px; border-radius: 50%; object-fit: cover; display: block; margin: 0 auto; border: 0; outline: none;"
                />
              </a>
            </div>
            <h1 class="brand-title" style="font-family: Georgia, 'Playfair Display', serif; font-size: 24px; color: #FFFFFF; margin: 14px 0 2px; letter-spacing: 0.08em; text-transform: uppercase; font-weight: 700;">Friends Collections</h1>
            <p class="brand-tagline" style="color: #E2BFB3; font-size: 11px; letter-spacing: 0.25em; text-transform: uppercase; margin: 0; font-weight: 500;">Style That Defines You</p>
            <div class="ornament" style="color: #D4AF37; font-size: 12px; letter-spacing: 6px; margin-top: 8px;">✦ ✦ ✦</div>
          </div>

          <!-- Main Content -->
          <div class="content-body">
            ${contentHtml}
          </div>

          <!-- Royal Boutique Footer -->
          <div class="footer">
            <p style="margin: 0 0 6px; font-weight: 600; color: #4A0E17;">
              Friends Collections • Flagship Boutique
            </p>
            <p style="margin: 0 0 8px;">
              7/4 Perambur High Road, 1st Cross St, Jamalia, Chennai - 600012
            </p>
            <p style="margin: 0 0 12px;">
              WhatsApp Helpline: <a href="https://wa.me/919500757024">+91 95007 57024</a> • Help Desk: <a href="mailto:${supportEmail}">${supportEmail}</a>
            </p>
            <div style="border-top: 1px solid #E5D5C8; padding-top: 10px; font-size: 10px; color: #A89C94;">
              © ${currentYear} Friends Collections. All rights reserved.<br>
              <a href="${clientUrl}" target="_blank">Visit Boutique Online</a>
            </div>
          </div>
        </div>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
};

// 1. Send Verification Token / OTP Email
exports.sendVerificationTokenEmail = async ({ to, token, name }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Hello,';
    const safeToken = escapeHtml(token);

    const contentHtml = `
      <h2 class="content-title">Your Verification Token</h2>
      <p class="content-text" style="text-align: center;">
        ${greeting}<br>
        Please use the 6-digit verification code below to securely authenticate your Friends Collections account.
      </p>

      <div class="token-box">
        <div class="token-label">Verification Code</div>
        <div class="token-digits">${safeToken}</div>
        <div class="token-expires">Valid for the next ${securityConfig.otp.ttlMinutes} minutes</div>
      </div>

      <p class="content-text" style="font-size: 12px; color: #7A726E; text-align: center;">
        If you did not request this token, please ignore this email or reach out to our team at 
        <a href="mailto:${getSupportEmail()}" style="color: #4A0E17;">${getSupportEmail()}</a>.
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `${safeToken} is your Friends Collections verification code`,
      preheader: `Your 6-digit authentication token is ${safeToken}. Valid for ${securityConfig.otp.ttlMinutes} minutes.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `🔑 ${token} is your Friends Collections Verification Code`,
      html,
      attachments: getLogoAttachment()
    });

    if (info?.messageId && info.messageId.startsWith('stub-') === false && nodemailer.getTestMessageUrl) {
      console.log('📬 [Email Sent] Preview URL:', nodemailer.getTestMessageUrl(info));
    }

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendVerificationTokenEmail:', error);
    throw error;
  }
};

// 1b. Send Forgot Password OTP Email
exports.sendForgotPasswordOtpEmail = async ({ to, token, name }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Hello,';
    const safeToken = escapeHtml(token);

    const contentHtml = `
      <h2 class="content-title">Password Reset Code</h2>
      <p class="content-text" style="text-align: center;">
        ${greeting}<br>
        We received a request to reset the password for your Friends Collections account. Use the 6-digit OTP code below to verify your identity and set a new password.
      </p>

      <div class="token-box">
        <div class="token-label">Password Reset OTP</div>
        <div class="token-digits">${safeToken}</div>
        <div class="token-expires">Valid for the next ${securityConfig.otp.ttlMinutes} minutes</div>
      </div>

      <p class="content-text" style="font-size: 13px; color: #7A726E; text-align: center;">
        Once verified, your new password will be activated and you will be securely logged into your boutique account.
      </p>

      <p class="content-text" style="font-size: 12px; color: #9E9590; text-align: center; border-top: 1px solid #EEDCD0; padding-top: 14px; margin-top: 20px;">
        If you did not request this password reset, please disregard this email or notify us immediately at 
        <a href="mailto:${getSupportEmail()}" style="color: #4A0E17; font-weight: 600;">${getSupportEmail()}</a>.
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `${safeToken} is your Friends Collections password reset code`,
      preheader: `Your 6-digit password reset OTP is ${safeToken}. Valid for ${securityConfig.otp.ttlMinutes} minutes.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `🔑 ${token} is your Friends Collections Password Reset Code`,
      html,
      attachments: getLogoAttachment()
    });

    if (info?.messageId && !info.messageId.startsWith('stub-') && nodemailer.getTestMessageUrl) {
      console.log('📬 [Password Reset OTP Sent] Preview URL:', nodemailer.getTestMessageUrl(info));
    }

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendForgotPasswordOtpEmail:', error);
    throw error;
  }
};

// 1c. Send Account Registration Verification Email (Token + Link)
exports.sendAccountVerificationEmail = async ({ to, token, verifyUrl, name }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Welcome,';
    const safeToken = escapeHtml(token);
    const safeVerifyUrl = escapeHtml(verifyUrl);

    const contentHtml = `
      <h2 class="content-title">Verify Your Friends Collections Account ✨</h2>
      <p class="content-text" style="text-align: center;">
        ${greeting}<br>
        Thank you for joining Friends Collections! To secure your account and start exploring our royal silk sarees, designer kurtis, and festive collections, please verify your email address.
      </p>

      <div class="token-box">
        <div class="token-label">Your 6-Digit Verification Code</div>
        <div class="token-digits">${safeToken}</div>
        <div class="token-expires">Valid for the next ${securityConfig.otp.ttlMinutes} minutes</div>
      </div>

      <div style="text-align: center; margin: 26px 0 16px;">
        <a href="${safeVerifyUrl}" class="cta-btn" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #4A0E17 0%, #681824 100%); color: #FFFFFF !important; text-decoration: none; padding: 15px 36px; font-size: 13px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; border-radius: 9999px; box-shadow: 0 8px 20px rgba(74, 14, 23, 0.3); border: 1px solid #D4AF37;">
          ✦ Verify Account & Enter Boutique ✦
        </a>
      </div>

      <p class="content-text" style="font-size: 12px; color: #7A726E; text-align: center; margin-top: 20px;">
        You can tap the button above to verify instantly, or enter the 6-digit code on the registration page.
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `Verify your Friends Collections account (${safeToken})`,
      preheader: `Welcome to Friends Collections! Verify your email using code ${safeToken} or tap the link.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `✨ Verify your Friends Collections Account (${token})`,
      html,
      attachments: getLogoAttachment()
    });

    if (info?.messageId && !info.messageId.startsWith('stub-') && nodemailer.getTestMessageUrl) {
      console.log('📬 [Account Verification Sent] Preview URL:', nodemailer.getTestMessageUrl(info));
    }

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendAccountVerificationEmail:', error);
    throw error;
  }
};

// 1d. Send OTP to Old / Current Email to Authorize Change
exports.sendOldEmailChangeOtp = async ({ to, token, newEmail, name }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Hello,';
    const safeToken = escapeHtml(token);
    const safeNewEmail = escapeHtml(newEmail);

    const contentHtml = `
      <h2 class="content-title">Authorize Email Address Change 🔒</h2>
      <p class="content-text" style="text-align: center;">
        ${greeting}<br>
        We received a request to change the email address of your Friends Collections account.
      </p>

      <div style="background: #FFF7ED; border: 1px solid #FED7AA; border-radius: 12px; padding: 12px 18px; margin: 16px auto; max-width: 440px; text-align: center;">
        <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.1em; color: #9A3412; font-weight: 700; display: block; margin-bottom: 2px;">Requested New Email</span>
        <strong style="color: #431407; font-size: 15px; font-family: monospace;">${safeNewEmail}</strong>
      </div>

      <p class="content-text" style="text-align: center;">
        To authorize this change, please enter your <strong>Current Email Security OTP</strong>:
      </p>

      <div class="token-box">
        <div class="token-label">Current Email Authorization OTP</div>
        <div class="token-digits">${safeToken}</div>
        <div class="token-expires">Valid for the next ${securityConfig.otp.ttlMinutes} minutes</div>
      </div>

      <p class="content-text" style="font-size: 12px; color: #7A726E; text-align: center; margin-top: 18px;">
        ⚠️ <strong>Security Rule:</strong> For your protection, your email will not be updated until <em>both</em> this code and the code sent to your new email are correctly entered.
      </p>

      <p class="content-text" style="font-size: 11px; color: #9E9590; text-align: center; border-top: 1px solid #EEDCD0; padding-top: 14px; margin-top: 16px;">
        If you did not make this request, please disregard this email or report immediately to 
        <a href="mailto:${getSupportEmail()}" style="color: #4A0E17; font-weight: 600;">${getSupportEmail()}</a>.
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `${safeToken} - Authorize Email Change on Friends Collections`,
      preheader: `Security Code ${safeToken} to authorize changing your Friends Collections account email.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `🔒 ${token} is your Security Code to Authorize Email Change`,
      html,
      attachments: getLogoAttachment()
    });

    if (info?.messageId && !info.messageId.startsWith('stub-') && nodemailer.getTestMessageUrl) {
      console.log('📬 [Old Email OTP Sent] Preview URL:', nodemailer.getTestMessageUrl(info));
    }

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendOldEmailChangeOtp:', error);
    throw error;
  }
};

// 1e. Send OTP to New Email to Confirm Ownership
exports.sendNewEmailChangeOtp = async ({ to, token, currentEmail, name }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Hello,';
    const safeToken = escapeHtml(token);

    const contentHtml = `
      <h2 class="content-title">Confirm Your New Email Address ✨</h2>
      <p class="content-text" style="text-align: center;">
        ${greeting}<br>
        You have requested to set this address as the primary email for your Friends Collections account.
      </p>

      <p class="content-text" style="text-align: center;">
        Please enter the confirmation OTP below to verify that you own this new inbox:
      </p>

      <div class="token-box">
        <div class="token-label">New Email Confirmation OTP</div>
        <div class="token-digits">${safeToken}</div>
        <div class="token-expires">Valid for the next ${securityConfig.otp.ttlMinutes} minutes</div>
      </div>

      <p class="content-text" style="font-size: 12px; color: #7A726E; text-align: center; margin-top: 18px;">
        Both this code and the security code sent to your existing email must be entered together on the verification screen to complete this update.
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `${safeToken} - Confirm New Email on Friends Collections`,
      preheader: `Confirmation Code ${safeToken} for your new Friends Collections account email.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `✨ ${token} is your Code to Confirm New Email Address`,
      html,
      attachments: getLogoAttachment()
    });

    if (info?.messageId && !info.messageId.startsWith('stub-') && nodemailer.getTestMessageUrl) {
      console.log('📬 [New Email OTP Sent] Preview URL:', nodemailer.getTestMessageUrl(info));
    }

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendNewEmailChangeOtp:', error);
    throw error;
  }
};

// 1f. Send OTP for Invoice Authorized Signature Change
exports.sendSignatureChangeOtpEmail = async ({ to, token, name }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Admin,';
    const safeToken = escapeHtml(token);

    const contentHtml = `
      <h2 class="content-title" style="color: #4A0E17;">🔒 Signature Change Authorization</h2>
      <p class="content-text" style="text-align: center;">
        ${greeting}<br>
        A security request was initiated in the Administrator Console to <strong>update or change the legal Authorized Signature</strong> for official Tax Invoices & Bills of Supply.
      </p>

      <div class="token-box" style="border: 2px dashed #C88A65; background: #FFFDF9;">
        <div class="token-label" style="color: #4A0E17; font-weight: 700; letter-spacing: 1px;">SIGNATURE AUTHORIZATION CODE</div>
        <div class="token-digits" style="color: #4A0E17; font-size: 34px; letter-spacing: 8px;">${safeToken}</div>
        <div class="token-expires" style="color: #8C827A;">Valid for the next ${securityConfig.otp.ttlMinutes} minutes</div>
      </div>

      <p class="content-text" style="font-size: 13px; color: #5C5552; text-align: center; margin-top: 16px;">
        Enter this 6-digit code in the dynamic confirmation popup to verify your identity and commit the new signature image.
      </p>

      <div style="background-color: #FFF4E5; border-left: 4px solid #E07A22; padding: 12px 16px; border-radius: 8px; margin: 20px 0;">
        <p style="margin: 0; font-size: 12px; color: #7B3E03; line-height: 1.5;">
          <strong>⚠️ Critical Security Notice:</strong> Authorized signatures appear on all legally binding customer receipts and GST invoices. If you did NOT initiate this change, immediately disregard this email and change your administrator password.
        </p>
      </div>

      <p class="content-text" style="font-size: 12px; color: #9E9590; text-align: center; border-top: 1px solid #EEDCD0; padding-top: 14px; margin-top: 20px;">
        Friends Collections Administration Security Desk • Chennai, Tamil Nadu
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `${token} is your Invoice Signature Authorization Code`,
      preheader: `Your 6-digit signature authorization code is ${token}. Valid for ${securityConfig.otp.ttlMinutes} minutes.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections Security" <friends.collection06@gmail.com>',
      to,
      subject: `🔒 ${token} is your Invoice Signature Authorization Code`,
      html,
      attachments: getLogoAttachment()
    });

    if (info?.messageId && !info.messageId.startsWith('stub-') && nodemailer.getTestMessageUrl) {
      console.log('📬 [Signature Change OTP Sent] Preview URL:', nodemailer.getTestMessageUrl(info));
    }

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendSignatureChangeOtpEmail:', error);
    throw error;
  }
};

// 2. Send Back In Stock Subscription Confirmation
exports.sendBackInStockSubscriptionEmail = async ({ to, name, phone, product, variant }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Hello,';
    const safeProductTitle = escapeHtml(product.title || '');
    const variantDesc = variant && (variant.color || variant.size)
      ? [variant.color, variant.size].filter(Boolean).map(escapeHtml).join(' • ')
      : '';
    const safePhone = escapeHtml(phone || '');
    const clientUrl = process.env.CLIENT_URL || 'https://friends-collection.vercel.app';
    const productUrl = `${clientUrl}/product/${product.slug || product._id}`;

    let productImageUrl = 'https://friends-collection.vercel.app/fallback-product-1.png';
    if (product.images && product.images.length > 0) {
      const raw = product.images[0];
      if (raw.startsWith('http://') || raw.startsWith('https://')) {
        productImageUrl = raw;
      } else {
        productImageUrl = `${clientUrl}${raw.startsWith('/') ? '' : '/'}${raw}`;
      }
    }

    const priceText = product.salePrice
      ? `<span style="font-size: 18px; font-weight: 800; color: #5B1130;">₹${product.salePrice}</span>
         <span style="font-size: 13px; text-decoration: line-through; color: #8C827A; margin-left: 6px;">₹${product.price}</span>`
      : `<span style="font-size: 18px; font-weight: 800; color: #5B1130;">₹${product.price}</span>`;

    const contentHtml = `
      <div style="text-align: center; margin-bottom: 12px;">
        <span style="background: linear-gradient(135deg, #FFF3CD 0%, #FFEBAA 100%); color: #856404; padding: 6px 16px; border-radius: 9999px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.16em; border: 1px solid #FFE082; display: inline-block;">
          ✦ WAITLIST REGISTERED ✦
        </span>
      </div>
      <h2 class="content-title" style="font-family: Georgia, serif; font-size: 22px; color: #3B0A11; text-align: center; margin-bottom: 10px;">
        You're on the Waitlist! 🔔
      </h2>
      <p class="content-text" style="text-align: center; margin-bottom: 20px;">
        ${greeting}<br>
        Thank you for your interest! We have registered your restock alert for this exclusive design. As soon as our master weavers and boutique restock it, you will receive an instant email notification!
      </p>

      <!-- Product Preview Card -->
      <div style="background: #FAF7F2; border: 1px solid #EEDCD0; border-radius: 20px; padding: 20px; margin: 20px 0; box-shadow: 0 4px 16px rgba(74, 14, 23, 0.05); text-align: center;">
        <a href="${productUrl}" target="_blank" style="display: block; text-decoration: none;">
          <img
            src="${escapeHtml(productImageUrl)}"
            alt="${safeProductTitle}"
            style="width: 200px; max-width: 100%; height: 250px; object-fit: cover; object-position: top; border-radius: 14px; border: 2px solid #D4AF37; box-shadow: 0 6px 18px rgba(74, 14, 23, 0.15); margin: 0 auto 14px; display: block;"
          />
        </a>

        <h3 style="margin: 0 0 6px; font-family: Georgia, serif; font-size: 18px; color: #3B0A11; font-weight: 700;">
          <a href="${productUrl}" target="_blank" style="color: #3B0A11; text-decoration: none;">${safeProductTitle}</a>
        </h3>

        ${variantDesc ? `
          <div style="margin: 0 0 8px;">
            <span style="background: #FFF3CD; color: #856404; padding: 3px 12px; border-radius: 9999px; font-size: 11px; font-weight: 700; border: 1px solid #FFE082;">
              Combination: ${variantDesc}
            </span>
          </div>
        ` : ''}

        <div style="margin: 8px 0 16px;">
          ${priceText}
        </div>

        <div>
          <a href="${productUrl}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #5B1130 0%, #762243 100%); color: #FFFFFF !important; font-family: -apple-system, sans-serif; font-size: 13px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; padding: 13px 32px; border-radius: 9999px; text-decoration: none; border: 1px solid #D4AF37; box-shadow: 0 6px 18px rgba(91, 17, 48, 0.3);">
            View Product in Boutique →
          </a>
        </div>
      </div>

      <!-- Boutique Contact & Phone Details -->
      <div style="background: #FFFFFF; border: 1px solid #EEDCD0; border-radius: 16px; padding: 16px; margin: 20px 0 10px;">
        <h4 style="margin: 0 0 6px; font-family: Georgia, serif; font-size: 13px; color: #4A0E17; font-weight: 700;">
          Have questions or want early booking? Contact our boutique:
        </h4>
        <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 12px; color: #4A4543; line-height: 1.6;">
          <tr>
            <td style="padding: 3px 0;">📞 <strong>Store Phone:</strong> <a href="tel:+919500757024" style="color: #5B1130; font-weight: bold; text-decoration: none;">+91 95007 57024</a></td>
          </tr>
          <tr>
            <td style="padding: 3px 0;">💬 <strong>WhatsApp:</strong> <a href="https://wa.me/919500757024?text=Hi%20Friends%20Collections,%20I%20have%20waitlisted%20for%20${encodeURIComponent(product.title || '')}" style="color: #2E7D32; font-weight: bold; text-decoration: none;">Chat on WhatsApp (+91 95007 57024)</a></td>
          </tr>
          <tr>
            <td style="padding: 3px 0;">📍 <strong>Showroom:</strong> 7/4 Perambur High Road, 1st Cross St, Jamalia, Chennai – 600012</td>
          </tr>
          ${safePhone ? `
          <tr>
            <td style="padding: 3px 0; color: #8C5338;">📱 <strong>Registered Alert Mobile:</strong> +91 ${safePhone}</td>
          </tr>
          ` : ''}
        </table>
      </div>
    `;

    const html = wrapInFriendsTheme({
      title: `You're on the waitlist for "${safeProductTitle}"`,
      preheader: `We'll email you the moment "${safeProductTitle}" is back in stock at Friends Collections.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `🔔 Waitlist Confirmed: "${product.title}" at Friends Collections`,
      html,
      attachments: getLogoAttachment()
    });

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendBackInStockSubscriptionEmail:', error);
    return { success: false, error: error.message };
  }
};

// 3. Send Back In Stock Alert When Product Restocked
exports.sendBackInStockAlertEmail = async ({ to, name, phone, product, variant }) => {
  try {
    const mailClient = await getTransporter();
    const safeName = escapeHtml(name);
    const greeting = safeName ? `Dear ${safeName},` : 'Hello,';
    const safeProductTitle = escapeHtml(product.title || '');
    const variantDesc = variant && (variant.color || variant.size)
      ? [variant.color, variant.size].filter(Boolean).map(escapeHtml).join(' • ')
      : '';
    const safePhone = escapeHtml(phone || '');
    const clientUrl = process.env.CLIENT_URL || 'https://friends-collection.vercel.app';
    const productUrl = `${clientUrl}/product/${product.slug || product._id}`;

    let productImageUrl = 'https://friends-collection.vercel.app/fallback-product-1.png';
    if (product.images && product.images.length > 0) {
      const raw = product.images[0];
      if (raw.startsWith('http://') || raw.startsWith('https://')) {
        productImageUrl = raw;
      } else {
        productImageUrl = `${clientUrl}${raw.startsWith('/') ? '' : '/'}${raw}`;
      }
    }

    const priceText = product.salePrice
      ? `<span style="font-size: 20px; font-weight: 800; color: #5B1130;">₹${product.salePrice}</span>
         <span style="font-size: 14px; text-decoration: line-through; color: #8C827A; margin-left: 8px;">₹${product.price}</span>`
      : `<span style="font-size: 20px; font-weight: 800; color: #5B1130;">₹${product.price}</span>`;

    const contentHtml = `
      <div style="text-align: center; margin-bottom: 12px;">
        <span style="background: linear-gradient(135deg, #E8F5E9 0%, #C8E6C9 100%); color: #1B5E20; padding: 6px 18px; border-radius: 9999px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.18em; border: 1px solid #A5D6A7; display: inline-block;">
          ✦ BACK IN STOCK AT OUR BOUTIQUE ✦
        </span>
      </div>
      <h2 class="content-title" style="font-family: Georgia, serif; font-size: 22px; color: #3B0A11; text-align: center; margin-bottom: 10px;">
        Great News! Your Favorite Garment is Back! ✨
      </h2>
      <p class="content-text" style="text-align: center; margin-bottom: 22px;">
        ${greeting}<br>
        The wait is finally over! <strong>"${safeProductTitle}"</strong> ${variantDesc ? `(${variantDesc})` : ''} has just arrived and been freshly restocked at our Chennai boutique.
      </p>

      <!-- Product Showcase Card (Clickable to Product Page) -->
      <div style="background: #FAF7F2; border: 1px solid #EEDCD0; border-radius: 20px; padding: 22px; margin: 20px 0; box-shadow: 0 4px 16px rgba(74, 14, 23, 0.05); text-align: center;">
        <a href="${productUrl}" target="_blank" style="display: block; text-decoration: none;">
          <img
            src="${escapeHtml(productImageUrl)}"
            alt="${safeProductTitle}"
            style="width: 220px; max-width: 100%; height: 280px; object-fit: cover; object-position: top; border-radius: 16px; border: 2px solid #D4AF37; box-shadow: 0 8px 24px rgba(74, 14, 23, 0.16); margin: 0 auto 16px; display: block;"
          />
        </a>

        <h3 style="margin: 0 0 6px; font-family: Georgia, serif; font-size: 19px; color: #3B0A11; font-weight: 700;">
          <a href="${productUrl}" target="_blank" style="color: #3B0A11; text-decoration: none;">${safeProductTitle}</a>
        </h3>

        ${variantDesc ? `
          <div style="margin: 0 0 10px;">
            <span style="background: #FFF3CD; color: #856404; padding: 3px 12px; border-radius: 9999px; font-size: 11px; font-weight: 700; border: 1px solid #FFE082;">
              Combination: ${variantDesc}
            </span>
          </div>
        ` : ''}

        <div style="margin: 10px 0 14px;">
          ${priceText}
        </div>

        <div style="margin-bottom: 18px;">
          <span style="display: inline-flex; align-items: center; gap: 6px; background: #E8F5E9; color: #2E7D32; font-size: 12px; font-weight: 700; padding: 4px 14px; border-radius: 8px;">
            🟢 In Stock Now (Strictly Limited Handcrafted Batches)
          </span>
        </div>

        <div>
          <a href="${productUrl}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #5B1130 0%, #762243 100%); color: #FFFFFF !important; font-family: -apple-system, sans-serif; font-size: 14px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.1em; padding: 15px 36px; border-radius: 9999px; text-decoration: none; border: 1px solid #D4AF37; box-shadow: 0 8px 22px rgba(91, 17, 48, 0.35);">
            Shop Now & Claim Yours →
          </a>
        </div>
      </div>

      <!-- Boutique & Contact Assistance Card -->
      <div style="background: #FFFFFF; border: 1px solid #EEDCD0; border-radius: 16px; padding: 18px; margin: 24px 0 10px;">
        <h4 style="margin: 0 0 8px; font-family: Georgia, serif; font-size: 14px; color: #4A0E17; font-weight: 700;">
          Need Assistance Ordering? Contact Our Boutique:
        </h4>
        <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 12px; color: #4A4543; line-height: 1.6;">
          <tr>
            <td style="padding: 4px 0;">📞 <strong>Store Phone:</strong> <a href="tel:+919500757024" style="color: #5B1130; font-weight: bold; text-decoration: none;">+91 95007 57024</a></td>
          </tr>
          <tr>
            <td style="padding: 4px 0;">💬 <strong>WhatsApp:</strong> <a href="https://wa.me/919500757024?text=Hi%20Friends%20Collections,%20I%20am%20interested%20in%20${encodeURIComponent(product.title || '')}" style="color: #2E7D32; font-weight: bold; text-decoration: none;">Chat on WhatsApp (+91 95007 57024)</a></td>
          </tr>
          <tr>
            <td style="padding: 4px 0;">📍 <strong>Showroom Hub:</strong> 7/4 Perambur High Road, 1st Cross St, Jamalia, Chennai – 600012</td>
          </tr>
          ${safePhone ? `
          <tr>
            <td style="padding: 4px 0; color: #8C5338;">📱 <strong>Registered Alert Mobile:</strong> +91 ${safePhone}</td>
          </tr>
          ` : ''}
        </table>
      </div>

      <p class="content-text" style="font-size: 12px; color: #7A726E; text-align: center; margin-top: 18px;">
        Tap the button or product photo above to open this garment directly on Friends Collections and complete your order.
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `Back in Stock: "${safeProductTitle}" is available now!`,
      preheader: `Good news! "${safeProductTitle}" has been restocked. Shop now before it sells out again.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `🎉 BACK IN STOCK: "${product.title}" is Now Available!`,
      html,
      attachments: getLogoAttachment()
    });

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendBackInStockAlertEmail:', error);
    return { success: false, error: error.message };
  }
};

// Render Full Campaign HTML
const renderCampaignHtml = (campaign, recipientName = '') => {
  const clientUrl = process.env.CLIENT_URL || 'https://friends-collection.vercel.app';
  const ctaUrl = sanitizeHttpUrl(campaign.ctaUrl, { allowRelative: true }) || `${clientUrl}/shop`;
  const safeBannerImage = sanitizeHttpUrl(campaign.bannerImage, { allowRelative: true });
  const safeTitle = escapeHtml(campaign.title || 'Festival Sale');
  const safeBadgeText = escapeHtml(campaign.badgeText || '');
  const safeHeadline = escapeHtml(campaign.headline || '');
  const safeCouponCode = escapeHtml(campaign.couponCode || '');
  const safeCtaText = escapeHtml(campaign.ctaText || '');
  const safeBodyHtml = sanitizeCampaignHtml(campaign.bodyHtml || '');

  const bannerHtml = safeBannerImage
    ? `
      <div style="margin: 0 0 24px; border-radius: 18px; overflow: hidden; border: 1px solid #EEDCD0; box-shadow: 0 4px 12px rgba(74, 14, 23, 0.08);">
        <img src="${escapeHtml(safeBannerImage)}" alt="${safeTitle}" style="width: 100%; max-height: 280px; object-fit: cover; display: block;" />
      </div>
    `
    : '';

  const badgeHtml = safeBadgeText
    ? `
      <div style="text-align: center; margin-bottom: 14px;">
        <span style="background: linear-gradient(135deg, #FFF3CD 0%, #FFEBAA 100%); color: #856404; padding: 6px 18px; border-radius: 9999px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.18em; border: 1px solid #FFE082; display: inline-block;">
          ✦ ${safeBadgeText} ✦
        </span>
      </div>
    `
    : '';

  const headlineHtml = safeHeadline
    ? `
      <h2 style="font-family: Georgia, 'Playfair Display', serif; font-size: 24px; color: #4A0E17; margin: 0 0 16px; font-weight: 700; text-align: center; line-height: 1.3;">
        ${safeHeadline}
      </h2>
    `
    : '';

  const couponHtml = safeCouponCode
    ? `
      <div style="background: linear-gradient(180deg, #FDF9F5 0%, #F5EDE4 100%); border: 2px dashed #C88A65; border-radius: 16px; padding: 18px 24px; text-align: center; margin: 24px 0;">
        <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.2em; color: #8C5338; font-weight: 700; display: block; margin-bottom: 6px;">
          Exclusive Festival Coupon Code
        </span>
        <span style="font-family: 'Courier New', Courier, monospace; font-size: 28px; letter-spacing: 6px; color: #4A0E17; font-weight: 900; background: #FFFFFF; padding: 6px 18px; border-radius: 10px; border: 1px solid #D4AF37; display: inline-block;">
          ${safeCouponCode}
        </span>
        <span style="font-size: 11px; color: #7A726E; display: block; margin-top: 8px;">
          Apply this code at checkout to claim your festive savings!
        </span>
      </div>
    `
    : '';

  const ctaBtnHtml = safeCtaText
    ? `
      <div style="text-align: center; margin: 28px 0 16px;">
        <a href="${escapeHtml(ctaUrl)}" class="cta-btn" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #4A0E17 0%, #681824 100%); color: #FFFFFF !important; text-decoration: none; padding: 15px 36px; font-size: 13px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; border-radius: 9999px; box-shadow: 0 8px 20px rgba(74, 14, 23, 0.3); border: 1px solid #D4AF37;">
          ${safeCtaText} →
        </a>
      </div>
    `
    : '';

  const contentHtml = `
    ${badgeHtml}
    ${bannerHtml}
    ${headlineHtml}
    <div style="font-size: 14px; line-height: 1.7; color: #3E3835; margin: 0 0 20px;">
      ${safeBodyHtml}
    </div>
    ${couponHtml}
    ${ctaBtnHtml}
  `;

  return wrapInFriendsTheme({
    title: campaign.subject || 'Special Festival Announcement - Friends Collections',
    preheader: campaign.preheader || campaign.subject,
    contentHtml
  });
};

// 4. Send Marketing / Festival Campaign Email
exports.sendCampaignEmail = async ({ to, name, campaign }) => {
  try {
    const mailClient = await getTransporter();
    const html = renderCampaignHtml(campaign, name);

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: campaign.subject,
      html,
      attachments: getLogoAttachment()
    });

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error(`❌ [Email Error] sendCampaignEmail to ${to}:`, error);
    return { success: false, error: error.message };
  }
};

// 5. Send Order Confirmation Email with PDF Invoice & Delivery Window
exports.sendOrderConfirmationEmail = async ({ order }) => {
  try {
    const customer = order.customer || {};
    const to = customer.email;
    const effectiveOrderId = (order.paymentMethod === 'razorpay' && order.paymentDetails?.razorpayOrderId)
      ? order.paymentDetails.razorpayOrderId
      : (order.orderId || '');

    if (!to) {
      console.log(`ℹ️ [Email Skipped] Order #${effectiveOrderId} customer provided no email address.`);
      return { success: false, reason: 'No customer email provided' };
    }

    const mailClient = await getTransporter();
    const { generateInvoicePdf, getExpectedDeliveryRange } = require('./invoiceGenerator');

    const deliveryRange = escapeHtml(order.expectedDeliveryDate || order.tracking?.estimatedDelivery || getExpectedDeliveryRange(order.createdAt || new Date()));
    const isPaid = order.paymentStatus === 'paid';
    const grandTotal = (Number(order.totalAmount) || 0) + (Number(order.shippingCharge) || 0);
    const clientUrl = (process.env.CLIENT_URL || 'https://friends-collection.vercel.app')
      .split(',')[0]
      .trim()
      .replace(/\/+$/, '');
    const trackUrl = `${clientUrl}/account?tab=track&orderId=${encodeURIComponent(effectiveOrderId)}`;
    const whatsappComplaintMsg = `Hi Friends Collections Support, I need assistance or want to raise a complaint regarding my Order #${effectiveOrderId}.\nCustomer: ${customer.name || ''}\nPhone: +91 ${customer.phone || ''}`;
    const whatsappComplaintUrl = `https://wa.me/919500757024?text=${encodeURIComponent(whatsappComplaintMsg)}`;

    const safeCustomerName = escapeHtml(customer.name || order.customerName || order.user?.name || 'Customer');
    const safeStreet = escapeHtml(customer.address?.street || '');
    const safeCity = escapeHtml(customer.address?.city || 'your address');
    const safeState = escapeHtml(customer.address?.state || '');
    const safePincode = escapeHtml(customer.address?.pincode || '');
    const safeCustomerPhone = escapeHtml(customer.phone || '');

    const itemsHtml = (order.items || []).map((it) => {
      const safeTitle = escapeHtml(it.title || it.name || it.product?.title || it.product?.name || 'Item');
      const varTxt = [it.color, it.size].filter(Boolean).map(escapeHtml).join(' • ');
      return `
        <tr style="border-bottom: 1px solid #EEDCD0;">
          <td style="padding: 12px 8px; font-size: 13px; color: #2D2522; font-weight: 600;">
            ${safeTitle}
            ${varTxt ? `<br><span style="font-size: 11px; color: #8C5338; font-weight: normal;">${varTxt}</span>` : ''}
          </td>
          <td style="padding: 12px 8px; font-size: 13px; color: #4A4543; text-align: center;">
            ${Number(it.quantity) || 1}
          </td>
          <td style="padding: 12px 8px; font-size: 13px; color: #4A0E17; font-weight: 700; text-align: right;">
            ₹${(Number(it.price) * Number(it.quantity)).toLocaleString('en-IN')}
          </td>
        </tr>
      `;
    }).join('');

    const paymentBadge = isPaid
      ? `<span style="display: inline-block; background-color: #E6F4EA; color: #137333; font-weight: bold; font-size: 11px; padding: 4px 10px; border-radius: 6px; border: 1px solid #CEEAD6;">✓ Paid Online via Razorpay</span>`
      : `<span style="display: inline-block; background-color: #FEF7E0; color: #B06000; font-weight: bold; font-size: 11px; padding: 4px 10px; border-radius: 6px; border: 1px solid #FEEFC3;">Cash on Delivery (COD)</span>`;

    const contentHtml = `
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="display: inline-block; background: #E6F4EA; color: #137333; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.15em; padding: 5px 14px; border-radius: 9999px; border: 1px solid #CEEAD6;">
          ✦ Order Received & Confirmed ✦
        </span>
        <h2 class="content-title" style="margin-top: 14px; margin-bottom: 8px;">
          Thanks for Shopping with Us!
        </h2>
        <p class="content-text" style="text-align: center; max-width: 480px; margin: 0 auto 16px;">
          Dear <strong>${safeCustomerName}</strong>, your order has been received and confirmed. Our boutique artisans are packing your garments with supreme care.
        </p>
      </div>

      <!-- Expected Delivery Window Banner -->
      <div style="background: linear-gradient(135deg, #FDF9F5 0%, #F5EDE4 100%); border: 2px dashed #C88A65; border-radius: 16px; padding: 18px 20px; text-align: center; margin: 20px 0;">
        <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.2em; color: #8C5338; font-weight: 700; display: block; margin-bottom: 4px;">
          Estimated Arrival Window
        </span>
        <span style="font-family: Georgia, serif; font-size: 20px; color: #4A0E17; font-weight: 800; display: inline-block;">
          📦 ${deliveryRange}
        </span>
        <span style="font-size: 11px; color: #7A726E; display: block; margin-top: 6px;">
          Standard Boutique Express Delivery to ${safeCity}
        </span>
      </div>

      <!-- Order Reference Pill -->
      <div style="text-align: center; margin: 18px 0;">
        <span style="font-size: 12px; color: #665C58;">Order Reference: </span>
        <span style="font-family: monospace; font-size: 15px; font-weight: bold; color: #4A0E17; background: #FAF7F2; padding: 4px 12px; border-radius: 8px; border: 1px solid #EEDCD0;">
          ${escapeHtml(effectiveOrderId)}
        </span>
      </div>

      <!-- Itemized Table -->
      <div style="margin: 24px 0; background: #FFFFFF; border: 1px solid #EEDCD0; border-radius: 14px; overflow: hidden;">
        <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse;">
          <thead>
            <tr style="background: #4A0E17; color: #FFFFFF; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em;">
              <th style="padding: 10px 8px; text-align: left;">Item</th>
              <th style="padding: 10px 8px; text-align: center; width: 40px;">Qty</th>
              <th style="padding: 10px 8px; text-align: right; width: 70px;">Total</th>
            </tr>
          </thead>
          <tbody>
            ${itemsHtml}
          </tbody>
        </table>
        <div style="background: #FAF7F2; padding: 14px 16px; border-top: 1px solid #EEDCD0;">
          <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 12px; line-height: 1.8;">
            <tr>
              <td style="color: #665C58;">Subtotal:</td>
              <td style="text-align: right; font-weight: bold; color: #2D2522;">₹${Number(order.totalAmount || 0).toLocaleString('en-IN')}</td>
            </tr>
            <tr>
              <td style="color: #665C58;">Delivery Charge:</td>
              <td style="text-align: right; font-weight: bold; color: #137333;">${Number(order.shippingCharge || 0) === 0 ? 'FREE' : `₹${order.shippingCharge}`}</td>
            </tr>
            <tr style="border-top: 1px dashed #D9C5B6; font-size: 14px;">
              <td style="padding-top: 8px; font-weight: bold; color: #4A0E17;">Grand Total:</td>
              <td style="padding-top: 8px; text-align: right; font-weight: 900; color: #4A0E17; font-size: 16px;">₹${grandTotal.toLocaleString('en-IN')}</td>
            </tr>
          </table>
        </div>
      </div>

      <!-- Payment & Address Details -->
      <div style="background: #FAF7F2; border: 1px solid #EEDCD0; border-radius: 14px; padding: 16px 20px; margin: 20px 0; font-size: 12px; line-height: 1.6;">
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td style="vertical-align: top; width: 50%; padding-right: 10px;">
              <strong style="color: #4A0E17; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; display: block; margin-bottom: 4px;">Delivering To:</strong>
              <span style="font-weight: 600; color: #2D2522;">${safeCustomerName}</span><br>
              <span style="color: #665C58;">
                ${safeStreet}<br>
                ${safeCity}, ${safeState} - ${safePincode}<br>
                Phone: +91 ${safeCustomerPhone}
              </span>
            </td>
            <td style="vertical-align: top; width: 50%; padding-left: 10px;">
              <strong style="color: #4A0E17; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; display: block; margin-bottom: 4px;">Payment Method:</strong>
              ${paymentBadge}<br>
              ${order.paymentDetails?.razorpayPaymentId ? `<span style="font-size: 11px; color: #665C58; display: block; margin-top: 4px;">Txn ID: <code style="font-family: monospace;">${escapeHtml(order.paymentDetails.razorpayPaymentId)}</code></span>` : ''}
              <span style="font-size: 11px; color: #8C5338; display: block; margin-top: 6px;">
                📎 <strong>Your Official Tax Invoice PDF</strong> is attached directly to this email.
              </span>
            </td>
          </tr>
        </table>
      </div>

      <!-- WhatsApp Complaint & Support Card -->
      <div style="background: #F0FDF4; border: 2px solid #86EFAC; border-radius: 18px; padding: 22px 24px; text-align: center; margin: 26px 0; box-shadow: 0 4px 14px rgba(34, 197, 94, 0.08);">
        <span style="display: inline-block; background: #DCFCE7; color: #15803D; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.12em; padding: 4px 14px; border-radius: 9999px; margin-bottom: 10px; border: 1px solid #BBF7D0;">
          Direct Boutique Support & Resolution
        </span>
        <h3 style="font-family: Georgia, serif; font-size: 17px; color: #14532D; margin: 0 0 8px; font-weight: 700;">
          Have Any Issues or Need Help with Your Order?
        </h3>
        <p style="font-size: 13px; color: #374151; margin: 0 0 18px; line-height: 1.5; max-width: 460px; margin-left: auto; margin-right: auto;">
          If any issue arises, you have delivery questions, or wish to raise a complaint, click the button below to chat directly with our store manager on WhatsApp. We resolve all customer concerns promptly!
        </p>
        <a href="${whatsappComplaintUrl}" target="_blank" style="display: inline-block; background: #25D366; color: #FFFFFF !important; text-decoration: none; padding: 14px 34px; font-size: 13px; font-weight: 800; border-radius: 9999px; box-shadow: 0 6px 18px rgba(37, 211, 102, 0.35); text-transform: uppercase; letter-spacing: 0.06em; font-family: -apple-system, sans-serif;">
          💬 Raise a Complaint on WhatsApp →
        </a>
      </div>

      <!-- CTA Track Button -->
      <div style="text-align: center; margin: 20px 0 16px;">
        <a href="${trackUrl}" class="cta-btn" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #4A0E17 0%, #681824 100%); color: #FFFFFF !important; text-decoration: none; padding: 14px 34px; font-size: 13px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; border-radius: 9999px; box-shadow: 0 8px 20px rgba(74, 14, 23, 0.3); border: 1px solid #D4AF37;">
          Track Live Order Status →
        </a>
      </div>

      <p class="content-text" style="font-size: 12px; color: #7A726E; text-align: center; margin-top: 20px;">
        Friends Collections Boutique • 7/4 Perambur High Road, 1st Cross St, Jamalia, Chennai – 600012<br>
        Direct Helpline: <a href="tel:+919500757024" style="color: #4A0E17; font-weight: 600;">+91 95007 57024</a> • Help Desk: <a href="mailto:${getSupportEmail()}" style="color: #4A0E17; font-weight: 600;">${getSupportEmail()}</a>
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: `Order Received & Confirmed #${effectiveOrderId} - Friends Collections`,
      preheader: `Thank you for shopping with us! Order #${effectiveOrderId} is confirmed. Expected arrival: ${deliveryRange}. Invoice attached.`,
      contentHtml
    });

    // Generate Invoice PDF to attach
    let pdfAttachment = [];
    try {
      const pdfBuffer = await generateInvoicePdf(order);
      pdfAttachment.push({
        filename: `Invoice-${effectiveOrderId}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf'
      });
    } catch (pdfErr) {
      console.error(`⚠️ Could not attach PDF invoice to email for order #${effectiveOrderId}:`, pdfErr);
    }

    const baseMailOptions = {
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: `🛍️ Order Confirmed #${effectiveOrderId} - Friends Collections (Invoice Attached)`,
      html
    };

    let info;
    try {
      info = await mailClient.sendMail({
        ...baseMailOptions,
        attachments: [...getLogoAttachment(), ...pdfAttachment]
      });
    } catch (sendWithPdfErr) {
      if (pdfAttachment.length > 0) {
        console.warn(`⚠️ [Order Email Retry] Sending #${effectiveOrderId} without PDF attachment after error:`, sendWithPdfErr?.message);
        info = await mailClient.sendMail({
          ...baseMailOptions,
          subject: `🛍️ Order Confirmed #${effectiveOrderId} - Friends Collections`,
          attachments: getLogoAttachment()
        });
      } else {
        throw sendWithPdfErr;
      }
    }

    console.log(`✅ [Order Confirmation Email] Delivered #${effectiveOrderId} (${pdfAttachment.length > 0 ? 'with PDF' : 'HTML'})`);
    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendOrderConfirmationEmail:', error);
    return { success: false, error: error.message };
  }
};

// 5B. Send Automatic Refund Notification Email (when concurrent checkout exhausts last item)
exports.sendAutoRefundOutOfStockEmail = async ({
  to,
  customerName = '',
  customerPhone = '',
  items = [],
  amountInr = 0,
  razorpayOrderId = '',
  razorpayPaymentId = '',
  refundId = '',
  autoRefunded = true
}) => {
  try {
    if (!to) {
      return { success: false, reason: 'No customer email provided' };
    }

    const mailClient = await getTransporter();
    const clientUrl = (process.env.CLIENT_URL || 'https://friends-collection.vercel.app')
      .split(',')[0]
      .trim()
      .replace(/\/+$/, '');
    const safeName = escapeHtml(customerName || 'Customer');
    const safeOrderId = escapeHtml(razorpayOrderId || 'N/A');
    const safePaymentId = escapeHtml(razorpayPaymentId || 'N/A');
    const safeRefundId = escapeHtml(refundId || 'Pending Manual Verification');
    const formattedAmount = Number(amountInr || 0).toLocaleString('en-IN');

    const itemsSummaryHtml = (Array.isArray(items) ? items : [])
      .map((it) => {
        const title = escapeHtml(it.title || 'Garment');
        const variant = [it.color, it.size].filter(Boolean).map(escapeHtml).join(' • ');
        return `<li style="margin: 4px 0; color: #2D2522; font-size: 13px;">
          <strong>${title}</strong>${variant ? ` (${variant})` : ''} × ${Number(it.quantity) || 1}
        </li>`;
      })
      .join('');

    const whatsappHelpMsg = `Hi Friends Collections Support, my order item sold out during payment.\nOrder Ref: ${razorpayOrderId}\nTransaction ID: ${razorpayPaymentId}\nRefund ID: ${refundId || 'N/A'}\nPhone: +91 ${customerPhone || ''}`;
    const whatsappHelpUrl = `https://wa.me/919500757024?text=${encodeURIComponent(whatsappHelpMsg)}`;

    const statusBadge = autoRefunded
      ? `<span style="display: inline-block; background: #E6F4EA; color: #137333; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.14em; padding: 6px 14px; border-radius: 9999px; border: 1px solid #CEEAD6;">💸 Item Sold Out • Automatic Refund Initiated</span>`
      : `<span style="display: inline-block; background: #FEF7E0; color: #B06000; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.14em; padding: 6px 14px; border-radius: 9999px; border: 1px solid #FEEFC3;">⚠️ Item Sold Out • Refund Support Required</span>`;

    const leadCopy = autoRefunded
      ? `The last available piece was purchased by another shopper moments before your order could be finalized, so no order was created. <strong>Your full payment of ₹${formattedAmount} has been automatically refunded</strong> and will reflect in your original payment method within <strong>5–7 business days</strong>.`
      : `The last available piece was purchased by another shopper moments before your order could be finalized, so no order was created. Please share the Transaction ID below with our support team on WhatsApp or email so we can complete your full refund of <strong>₹${formattedAmount}</strong> immediately (5–7 business days).`;

    const contentHtml = `
      <div style="text-align: center; margin-bottom: 22px;">
        ${statusBadge}
        <h2 class="content-title" style="margin-top: 14px; margin-bottom: 10px;">
          Refund Details for Your Payment
        </h2>
        <p class="content-text" style="text-align: center; max-width: 500px; margin: 0 auto;">
          Dear <strong>${safeName}</strong>,<br><br>
          ${leadCopy}
        </p>
      </div>

      <div style="background: #FAF7F2; border: 1px solid #EEDCD0; border-radius: 14px; padding: 18px 20px; margin: 20px 0;">
        <strong style="color: #4A0E17; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; display: block; margin-bottom: 10px;">
          Transaction & Refund Reference
        </strong>
        <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 13px; line-height: 1.9;">
          <tr>
            <td style="color: #665C58;">Refund Amount:</td>
            <td style="text-align: right; font-weight: 800; color: #4A0E17;">₹${formattedAmount}</td>
          </tr>
          <tr>
            <td style="color: #665C58;">Refund ID:</td>
            <td style="text-align: right; font-family: monospace; font-weight: 700; color: #137333;">${safeRefundId}</td>
          </tr>
          <tr>
            <td style="color: #665C58;">Transaction / Payment ID:</td>
            <td style="text-align: right; font-family: monospace; font-weight: 600; color: #2D2522;">${safePaymentId}</td>
          </tr>
          <tr>
            <td style="color: #665C58;">Order Reference:</td>
            <td style="text-align: right; font-family: monospace; color: #2D2522;">${safeOrderId}</td>
          </tr>
          <tr>
            <td style="color: #665C58;">Estimated Credit Time:</td>
            <td style="text-align: right; font-weight: 700; color: #2D2522;">5–7 Business Days</td>
          </tr>
        </table>
      </div>

      ${itemsSummaryHtml ? `
        <div style="background: #FFFFFF; border: 1px solid #EEDCD0; border-radius: 14px; padding: 14px 18px; margin: 16px 0;">
          <strong style="color: #4A0E17; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; display: block; margin-bottom: 6px;">Sold-Out Item(s):</strong>
          <ul style="margin: 0; padding-left: 18px;">${itemsSummaryHtml}</ul>
        </div>
      ` : ''}

      <div style="text-align: center; margin: 24px 0 12px;">
        <a href="${whatsappHelpUrl}" target="_blank" style="display: inline-block; background: #25D366; color: #FFFFFF !important; text-decoration: none; padding: 12px 26px; font-size: 12px; font-weight: 800; border-radius: 9999px; margin: 4px;">
          💬 Need Help on WhatsApp
        </a>
        <a href="${clientUrl}/shop" target="_blank" style="display: inline-block; background: #4A0E17; color: #FFFFFF !important; text-decoration: none; padding: 12px 26px; font-size: 12px; font-weight: 700; border-radius: 9999px; margin: 4px;">
          Browse Similar Dresses →
        </a>
      </div>

      <p class="content-text" style="font-size: 12px; color: #7A726E; text-align: center; margin-top: 16px;">
        Helpline: <a href="tel:+919500757024" style="color: #4A0E17; font-weight: 600;">+91 95007 57024</a> • Help Desk: <a href="mailto:${getSupportEmail()}" style="color: #4A0E17; font-weight: 600;">${getSupportEmail()}</a>
      </p>
    `;

    const html = wrapInFriendsTheme({
      title: autoRefunded
        ? `Automatic Refund Initiated (${safeRefundId}) - Friends Collections`
        : `Item Sold Out • Payment Refund Reference - Friends Collections`,
      preheader: `Item sold out before confirmation. Full refund of ₹${formattedAmount} (Refund ID: ${safeRefundId}) will reflect in 5–7 business days.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject: autoRefunded
        ? `💸 Automatic Refund Initiated (₹${formattedAmount}) • Ref #${razorpayOrderId}`
        : `⚠️ Item Sold Out • Payment Refund Reference #${razorpayOrderId}`,
      html,
      attachments: getLogoAttachment()
    });

    return { success: true, messageId: info?.messageId };
  } catch (error) {
    console.error('❌ [Email Error] sendAutoRefundOutOfStockEmail:', error);
    return { success: false, error: error.message };
  }
};

// 6. Send Customer Inquiry Notification to Boutique Business Email
exports.sendContactInquiryToBusinessEmail = async ({ inquiry }) => {
  try {
    const mailClient = await getTransporter();
    const adminEmail = (process.env.ADMIN_EMAIL || process.env.BUSINESS_EMAIL || 'friends.collection06@gmail.com').trim().toLowerCase();
    const supportEmail = (process.env.SUPPORT_EMAIL || 'friends.collection.support@gmail.com').trim().toLowerCase();

    // Dual notification recipients: both old business mail and help desk mail receive the inquiry
    const businessRecipients = Array.from(new Set([adminEmail, supportEmail].filter(Boolean)));

    const safeName = escapeHtml(inquiry.name || 'Customer');
    const safeEmail = escapeHtml(inquiry.email || 'N/A');
    const safePhone = escapeHtml(inquiry.phone || 'N/A');
    const safeSubject = escapeHtml(inquiry.subject || 'General Inquiry');
    const safeInquiryId = escapeHtml(inquiry.inquiryId || `INQ-${Date.now().toString().slice(-6)}`);
    const safeMessage = escapeHtml(inquiry.message || '').replace(/\n/g, '<br>');
    const cleanPhoneDigits = (inquiry.phone || '').replace(/\D/g, '');
    const rawName = (inquiry.name || 'Customer').trim();
    const rawInquiryId = (inquiry.inquiryId || '').trim();
    const rawSubject = (inquiry.subject || 'General Inquiry').trim();
    const rawEmail = (inquiry.email || '').trim();
    const whatsappLink = `https://wa.me/91${cleanPhoneDigits}?text=${encodeURIComponent(`Hi ${rawName}, this is Friends Collections replying to your inquiry #${rawInquiryId}.`)}`;
    const mailtoReply = `mailto:${encodeURIComponent(rawEmail)}?subject=${encodeURIComponent(`Re: [Inquiry #${rawInquiryId}] ${rawSubject} - Friends Collections`)}`;
    const formattedDate = new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short'
    });

    const contentHtml = `
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="display: inline-block; background: #FEF3C7; color: #92400E; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.14em; padding: 5px 16px; border-radius: 9999px; border: 1px solid #FDE68A;">
          📩 New Customer Request / Inquiry
        </span>
        <h2 class="content-title" style="margin-top: 14px; font-size: 22px;">New Request from ${safeName}</h2>
        <p class="content-text" style="text-align: center; color: #6B7280; margin-top: 4px;">
          Reference ID: <strong style="color: #4A0E17; font-family: monospace;">#${safeInquiryId}</strong> • Received: ${formattedDate} (IST)
        </p>
      </div>

      <!-- Customer Details Card -->
      <div style="background: #FDFBF7; border: 1px solid #EAD8B1; border-radius: 16px; padding: 20px 22px; margin-bottom: 22px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse; font-size: 13px;">
          <tr>
            <td style="padding: 6px 0; color: #78716C; width: 130px; font-weight: 600;">Customer Name:</td>
            <td style="padding: 6px 0; color: #1C1917; font-weight: 700;">${safeName}</td>
          </tr>
          <tr>
            <td style="padding: 6px 0; color: #78716C; font-weight: 600;">Customer Email:</td>
            <td style="padding: 6px 0;">
              <a href="${mailtoReply}" style="color: #4A0E17; font-weight: 700; text-decoration: underline;">${safeEmail}</a>
            </td>
          </tr>
          <tr>
            <td style="padding: 6px 0; color: #78716C; font-weight: 600;">Mobile Phone:</td>
            <td style="padding: 6px 0; color: #1C1917; font-weight: 600;">
              ${safePhone !== 'N/A' ? `<a href="tel:${safePhone.replace(/\s/g, '')}" style="color: #1C1917; text-decoration: none;">📞 +91 ${safePhone}</a>` : 'Not provided'}
            </td>
          </tr>
          <tr>
            <td style="padding: 6px 0; color: #78716C; font-weight: 600;">Inquiry Topic:</td>
            <td style="padding: 6px 0; color: #991B1B; font-weight: 700;">${safeSubject}</td>
          </tr>
        </table>
      </div>

      <!-- Customer's Message Block -->
      <div style="margin-bottom: 26px;">
        <div style="font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.1em; color: #78716C; margin-bottom: 8px;">
          Customer's Message:
        </div>
        <div style="background: #FFFFFF; border-left: 4px solid #D4AF37; border-top: 1px solid #F3F4F6; border-right: 1px solid #F3F4F6; border-bottom: 1px solid #F3F4F6; border-radius: 0 14px 14px 0; padding: 18px 20px; font-size: 14px; line-height: 1.6; color: #1F2937; box-shadow: 0 2px 6px rgba(0,0,0,0.02);">
          ${safeMessage}
        </div>
      </div>

      <!-- Quick Action Reply Buttons -->
      <div style="text-align: center; margin: 26px 0 16px; padding: 18px; background: #F8FAFC; border-radius: 16px; border: 1px dashed #CBD5E1;">
        <div style="font-size: 12px; font-weight: 700; color: #475569; margin-bottom: 14px; text-transform: uppercase; letter-spacing: 0.08em;">
          Fast Boutique Response Actions
        </div>
        <div>
          <a href="${mailtoReply}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #4A0E17 0%, #681824 100%); color: #FFFFFF !important; text-decoration: none; padding: 12px 26px; font-size: 13px; font-weight: 700; border-radius: 9999px; margin: 4px 6px; box-shadow: 0 4px 12px rgba(74, 14, 23, 0.25);">
            ✉️ Reply via Email
          </a>
          ${cleanPhoneDigits ? `
          <a href="${whatsappLink}" target="_blank" style="display: inline-block; background: #25D366; color: #FFFFFF !important; text-decoration: none; padding: 12px 26px; font-size: 13px; font-weight: 700; border-radius: 9999px; margin: 4px 6px; box-shadow: 0 4px 12px rgba(37, 211, 102, 0.3);">
            💬 Reply on WhatsApp
          </a>` : ''}
        </div>
      </div>

      <p class="content-text" style="font-size: 11px; color: #9CA3AF; text-align: center; margin-top: 20px;">
        Notification generated by Friends Collections Boutique Portal
      </p>
    `;

    const subject = sanitizeEmailHeader(`📩 [New Request #${rawInquiryId}] ${rawSubject} from ${rawName}`);
    const html = wrapInFriendsTheme({
      title: `New Customer Inquiry #${rawInquiryId}`,
      preheader: `Inquiry from ${rawName} (${rawEmail}): ${String(inquiry.message || '').slice(0, 80)}...`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to: businessRecipients,
      replyTo: rawEmail ? `${sanitizeEmailHeader(rawName)} <${sanitizeEmailHeader(rawEmail)}>` : undefined,
      subject,
      html,
      attachments: getLogoAttachment()
    });

    let previewUrl = null;
    if (info && nodemailer.getTestMessageUrl) {
      try {
        previewUrl = nodemailer.getTestMessageUrl(info) || null;
      } catch (e) {}
      if (previewUrl) console.log('📬 [Business Inquiry Preview URL]:', previewUrl);
    }

    return {
      success: true,
      messageId: info?.messageId,
      previewUrl,
      to: businessRecipients.join(', '),
      subject,
      html
    };
  } catch (error) {
    console.error('❌ [Email Error] sendContactInquiryToBusinessEmail:', error);
    return { success: false, error: error.message };
  }
};

// 7. Send Request Confirmation & Receipt Acknowledgment to Sender
exports.sendContactInquiryConfirmationToUserEmail = async ({ inquiry }) => {
  try {
    const to = inquiry.email;
    if (!to) {
      console.log('ℹ️ [Email Skipped] Inquiry sender provided no email address.');
      return { success: false, reason: 'No customer email provided' };
    }

    const mailClient = await getTransporter();
    const safeName = escapeHtml(inquiry.name || 'Customer');
    const safeSubject = escapeHtml(inquiry.subject || 'General Inquiry');
    const safeInquiryId = escapeHtml(inquiry.inquiryId || `INQ-${Date.now().toString().slice(-6)}`);
    const safePhone = escapeHtml(inquiry.phone || '');
    const safeMessage = escapeHtml(inquiry.message || '').replace(/\n/g, '<br>');
    const rawInquiryId = (inquiry.inquiryId || '').trim();
    const whatsappHelpUrl = `https://wa.me/919500757024?text=${encodeURIComponent(`Hi Friends Collections, I submitted inquiry #${rawInquiryId} and would like quick assistance.`)}`;

    const contentHtml = `
      <div style="text-align: center; margin-bottom: 24px;">
        <span style="display: inline-block; background: #DCFCE7; color: #15803D; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.14em; padding: 5px 16px; border-radius: 9999px; border: 1px solid #BBF7D0;">
          ✨ Request Received & Confirmed
        </span>
        <h2 class="content-title" style="margin-top: 14px; font-size: 22px;">We've Received Your Request!</h2>
        <p class="content-text" style="text-align: center; max-width: 500px; margin: 8px auto 0; font-size: 14px; color: #4B5563;">
          Hello <strong style="color: #1F2937;">${safeName}</strong>, thank you for reaching out to Friends Collections! Our boutique team has safely received your message.
        </p>
      </div>

      <!-- Request Summary Box -->
      <div style="background: #FFFDF9; border: 2px solid #F3E8D2; border-radius: 18px; padding: 22px 24px; margin-bottom: 24px; box-shadow: 0 4px 16px rgba(180, 83, 9, 0.05);">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse; border-bottom: 1px solid #F3E8D2; padding-bottom: 12px; margin-bottom: 14px;">
          <tr>
            <td>
              <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #92400E;">Inquiry Reference</span>
              <div style="font-family: Georgia, serif; font-size: 17px; font-weight: 700; color: #4A0E17; margin-top: 2px;">#${safeInquiryId}</div>
            </td>
            <td style="text-align: right;">
              <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #059669;">Status</span>
              <div style="font-size: 12px; font-weight: 700; color: #047857; margin-top: 2px;">● Safely Received</div>
            </td>
          </tr>
        </table>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse; font-size: 13px;">
          <tr>
            <td style="padding: 6px 0; color: #78716C; width: 130px; font-weight: 600;">Topic / Subject:</td>
            <td style="padding: 6px 0; color: #1C1917; font-weight: 700;">${safeSubject}</td>
          </tr>
          ${safePhone ? `
          <tr>
            <td style="padding: 6px 0; color: #78716C; font-weight: 600;">Contact Mobile:</td>
            <td style="padding: 6px 0; color: #1C1917; font-weight: 600;">+91 ${safePhone}</td>
          </tr>` : ''}
          <tr>
            <td style="padding: 6px 0; color: #78716C; font-weight: 600;">Expected Response:</td>
            <td style="padding: 6px 0; color: #047857; font-weight: 700;">Within 2 to 4 Business Hours</td>
          </tr>
        </table>

        <div style="margin-top: 14px; border-top: 1px dashed #E5E7EB; padding-top: 12px;">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #9CA3AF; margin-bottom: 6px;">
            Copy of your message:
          </div>
          <div style="background: #FFFFFF; border-radius: 10px; padding: 12px 14px; font-size: 13px; color: #374151; font-style: italic; border: 1px solid #F3F4F6;">
            &ldquo;${safeMessage}&rdquo;
          </div>
        </div>
      </div>

      <!-- WhatsApp Direct Support Card -->
      <div style="background: #F0FDF4; border: 2px solid #86EFAC; border-radius: 18px; padding: 20px 22px; text-align: center; margin: 24px 0; box-shadow: 0 4px 14px rgba(34, 197, 94, 0.08);">
        <span style="display: inline-block; background: #DCFCE7; color: #15803D; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.12em; padding: 3px 12px; border-radius: 9999px; margin-bottom: 8px; border: 1px solid #BBF7D0;">
          Need Immediate Assistance?
        </span>
        <h3 style="font-family: Georgia, serif; font-size: 16px; color: #14532D; margin: 0 0 6px; font-weight: 700;">
          Chat with Our Store Artisans on WhatsApp
        </h3>
        <p style="font-size: 12px; color: #374151; margin: 0 0 16px; line-height: 1.5; max-width: 440px; margin-left: auto; margin-right: auto;">
          Looking for dress size availability, matching dupattas, custom stitching, or immediate store orders? Tap below for instant live chat!
        </p>
        <a href="${whatsappHelpUrl}" target="_blank" style="display: inline-block; background: #25D366; color: #FFFFFF !important; text-decoration: none; padding: 12px 30px; font-size: 13px; font-weight: 800; border-radius: 9999px; box-shadow: 0 6px 18px rgba(37, 211, 102, 0.35); text-transform: uppercase; letter-spacing: 0.06em; font-family: -apple-system, sans-serif;">
          💬 Chat with Us on WhatsApp →
        </a>
      </div>

      <!-- Boutique Contact Details -->
      <div style="background: #F8FAFC; border-radius: 16px; padding: 16px 20px; font-size: 12px; color: #64748B; text-align: center; line-height: 1.6; border: 1px solid #E2E8F0;">
        <strong style="color: #0F172A;">Friends Collections Boutique</strong><br>
        📍 7/4 Perambur High Road, 1st Cross St, Jamalia, Chennai – 600012<br>
        ✉️ Help Desk: <a href="mailto:${getSupportEmail()}" style="color: #4A0E17; font-weight: 700;">${getSupportEmail()}</a><br>
        📞 Direct Helpline: <a href="tel:+919500757024" style="color: #4A0E17; font-weight: 700;">+91 95007 57024</a> • ⏰ Open All 7 Days (10:00 AM – 9:30 PM)
      </div>
    `;

    const subject = `✨ We've Received Your Request #${safeInquiryId} - Friends Collections`;
    const html = wrapInFriendsTheme({
      title: `Request Received #${safeInquiryId} - Friends Collections`,
      preheader: `Thank you for contacting Friends Collections, ${safeName}! We have received your request and will get back to you shortly.`,
      contentHtml
    });

    const info = await mailClient.sendMail({
      from: process.env.EMAIL_FROM || '"Friends Collections" <friends.collection06@gmail.com>',
      to,
      replyTo: getSupportReplyTo(),
      subject,
      html,
      attachments: getLogoAttachment()
    });

    let previewUrl = null;
    if (info && nodemailer.getTestMessageUrl) {
      try {
        previewUrl = nodemailer.getTestMessageUrl(info) || null;
      } catch (e) {}
      if (previewUrl) console.log('📬 [User Confirmation Preview URL]:', previewUrl);
    }

    return {
      success: true,
      messageId: info?.messageId,
      previewUrl,
      to,
      subject,
      html
    };
  } catch (error) {
    console.error('❌ [Email Error] sendContactInquiryConfirmationToUserEmail:', error);
    return { success: false, error: error.message };
  }
};

exports.renderCampaignHtml = renderCampaignHtml;
exports.wrapInFriendsTheme = wrapInFriendsTheme;
exports.sendViaMailRelay = sendViaMailRelay;
