# Friends Collections — Developer Security Reference

Technical security documentation covering implemented defenses, attacker techniques mitigated, architecture, configuration, and automated test suites across `server/`, `client/`, and `mail-service/`.

---

## 1. Security Architecture Summary

| Layer | Key Modules | Purpose |
| :--- | :--- | :--- |
| **Gateway & App Hardening** | [`server/server.js`](./server/server.js), [`vercel.json`](./vercel.json), [`client/vercel.json`](./client/vercel.json) | `trust proxy`, Helmet headers, strict CORS allowlist, HPP protection, CSP (`object-src 'none'; frame-ancestors 'none'`), `$` / `.` / `__proto__` / `constructor` / `prototype` input stripping. |
| **Centralized Thresholds** | [`server/config/securityConfig.js`](./server/config/securityConfig.js) | All OTP, auth lockout, COD, quantity, duplicate-window, CAPTCHA, email quota, and rate-limit rules configurable via env vars. |
| **Input & Sanitization Helpers** | [`server/utils/securityHelpers.js`](./server/utils/securityHelpers.js) | Phone/PIN/address/email normalizers, HMAC-SHA256 OTP hashing (`verifyOtpHash`), CRLF header stripping, ReDoS `escapeRegex`, `parsePagination`, `sanitizeCampaignHtml`, `sanitizeHttpUrl`. |
| **Risk & COD Engine** | [`server/utils/riskEngine.js`](./server/utils/riskEngine.js), [`server/models/RiskProfile.js`](./server/models/RiskProfile.js) | Multi-signal checkout risk scoring (phone, email, address fingerprint, order value, velocity, RTO/refusal history) + admin moderation flags + conditional Turnstile check. |
| **Authoritative Pricing & OCC Stock** | [`server/utils/orderPricing.js`](./server/utils/orderPricing.js), [`server/utils/inventoryManager.js`](./server/utils/inventoryManager.js) | Server-only DB prices/GST/shipping computation, positive integer qty validation, active product checks, atomic `$inc` stock deduction and one-time `stockRestored` restocking. |
| **Rate Limiting & Concurrency** | [`server/middleware/rateLimiter.js`](./server/middleware/rateLimiter.js) | Bounded `MemoryRateLimitStore` (`express-rate-limit` v7), per-endpoint policies, compound keys (IP, phone, email, user/session), in-flight concurrency guards, `Retry-After` `429`. |
| **Upload Validation** | [`server/middleware/upload.js`](./server/middleware/upload.js) | `validateUploadedImages` inspects buffer magic bytes (`JPEG`, `PNG`, `WEBP`, `GIF`) + `sharp().metadata()` dimensions (`<= 10000px`), rejecting disguised scripts/SVGs. |
| **Audit Logging** | [`server/models/AuditLog.js`](./server/models/AuditLog.js), [`server/utils/auditLogger.js`](./server/utils/auditLogger.js) | Redacted audit trail for failed lockouts, blocked COD/payments, refunds, product/stock/setting mutations, and risk overrides. |
| **Vercel Mail Relay** | [`mail-service/lib/security.js`](./mail-service/lib/security.js), [`mail-service/api/send.js`](./mail-service/api/send.js) | Bearer secret + HMAC-SHA256(`${timestamp}.${nonce}.${rawBody}`) + 60s drift + nonce anti-replay + header/size sanitization. |

---

## 2. Attacker Techniques & Mitigations Matrix

1. **Automated Guest COD Floods & Shared-IP Collateral Risk**:
   - *Mitigation*: Compound limiters (`codOrderIpLimiter`, `codOrderLimiter`, `checkoutLimiter`, `createConcurrencyLimiter`), multi-signal risk scoring across normalized 10-digit Indian phone + `addressFingerprint` + `RiskProfile` rather than IP-only blocking, `idempotencyKey` unique sparse index on `Order`, and `duplicateOrderWindowMinutes` identical fingerprint check (`409 Conflict`).
2. **Cart Price / Shipping / Tax / Quantity Tampering**:
   - *Mitigation*: `buildVerifiedOrderPricing` ignores client `price`, `totalAmount`, `shippingCharge`, and `gstRate`. Enforces `Number.isInteger(qty) && qty >= 1`, `maxQtyPerItem`, `maxTotalQtyPerOrder`, and `product.isActive !== false`.
3. **Payment Forgery, Amount Mismatch, Reuse & Webhook Replay / Races**:
   - *Mitigation*: [`server/routes/payment.js`](./server/routes/payment.js) enforces constant-time HMAC signature verification (`timingSafeEqual`), fetches payment status/currency/order match from Razorpay API, verifies `payment.amount === draft.grandTotalPaise`, binds `razorpayPaymentId` uniquely to one order, acquires an atomic `PaymentDraft` lock (`pending` $\rightarrow$ `processing`) to serialize concurrent `/verify` and `/webhook` calls, and enforces fail-closed webhook HMAC validation + [`WebhookEvent`](./server/models/WebhookEvent.js) unique `eventId` deduplication.
4. **Inventory Race Conditions & Double Restocking**:
   - *Mitigation*: `deductOrderStockAtomically` uses conditional MongoDB updates; cancellation and refund handlers use an atomic `{ stockRestored: { $ne: true } }` guard before calling `restoreOrderItemsAtomically`.
5. **OTP Brute Force, Account Enumeration & Email Bombing**:
   - *Mitigation*: All OTPs stored as HMAC-SHA256 digests in [`VerificationToken`](./server/models/VerificationToken.js) (never plaintext, no `debugCode` responses); 60s resend cooldown; 5-minute TTL; 5-attempt invalidation; account lockout (`failedLoginAttempts` / `lockUntil`); generic `200` responses on `/register`, `/request-token`, `/resend-verification`, and `/forgot-password-request`; `tokenVersion` bump on password change/reset; Google `accessToken` `aud`/`azp` check; daily global and per-recipient hourly email caps + CRLF stripping in [`emailService.js`](./server/utils/emailService.js).
6. **IDOR, PII Leaks & ReDoS / Injection / Mass Assignment**:
   - *Mitigation*: [`errorHandler.js`](./server/middleware/errorHandler.js) strips stack traces and internal error details in production; `/health` omits DB hostname; `/orders/by-phone/:phone` requires `auth` and restricts non-admin results to the caller's owned orders/email/phone; `/orders/track/:orderId` masks `name`, `street`, `email`, `phone`, `gstNumber` for unverified callers; `POST/GET /orders/invoice/sample/pdf` requires `auth + admin` and validates `signatureImage` strictly inside `server/uploads`; `escapeRegex` + `parsePagination` guard searches; `ALLOWED_SETTINGS_KEYS` in [`settingsController.js`](./server/controllers/settingsController.js) prevents arbitrary settings writes; `sanitizeVariant` prevents variant object spread mass assignment.
7. **Stored / Reflected XSS & File Upload Spoofing**:
   - *Mitigation*: `sanitizeCampaignHtml` + `sanitizeHttpUrl` applied on backend campaigns, banners, order tracking URLs, and frontend preview in [`CampaignManager.jsx`](./client/src/admin/CampaignManager.jsx); SVG uploads blocked in both UI and `validateUploadedImages`.

---

## 3. Environment Variables Reference

### Render Backend (`server/`)
- **Core Auth & Secrets**: `MONGODB_URI`, `JWT_SECRET`, `ADMIN_JWT_EXPIRE` (`1d`), `JWT_EXPIRY` (`7d`), `OTP_HASH_SECRET`, `TRUST_PROXY` (`1`)
- **OTP & Login**: `OTP_TTL_MINUTES` (`5`), `OTP_RESEND_COOLDOWN_SECONDS` (`60`), `OTP_MAX_ATTEMPTS` (`5`), `OTP_MAX_REQUESTS_PER_WINDOW` (`3`), `OTP_REQUEST_WINDOW_MINUTES` (`15`), `OTP_IP_HOURLY_LIMIT` (`15`), `OTP_IP_DAILY_LIMIT` (`40`), `AUTH_MAX_FAILED_LOGINS` (`5`), `AUTH_ACCOUNT_LOCK_MINUTES` (`15`)
- **Checkout & COD**: `COD_ENABLED` (`true`), `COD_MAX_AMOUNT_INR` (`10000`), `COD_MAX_ACTIVE_ORDERS` (`3`), `COD_MAX_ORDERS_PER_PHONE_24H` (`3`), `COD_REQUIRE_OTP_RISK_SCORE` (`35`), `COD_ALWAYS_REQUIRE_GUEST_OTP` (`false`), `COD_MANUAL_REVIEW_RISK_SCORE` (`55`), `COD_BLOCK_RISK_SCORE` (`85`), `COD_MAX_RTO_REFUSALS` (`2`), `COD_BLOCKED_PINCODES`, `CHECKOUT_MAX_QTY_PER_ITEM` (`10`), `CHECKOUT_MAX_TOTAL_QTY` (`25`), `CHECKOUT_DUPLICATE_WINDOW_MINUTES` (`10`)
- **Payments & Captcha**: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `TURNSTILE_ENABLED`, `TURNSTILE_SECRET_KEY`, `TURNSTILE_SITE_KEY`
- **Mail Relay & Fallback**: `MAIL_RELAY_URL`, `MAIL_RELAY_SECRET`, `BREVO_API_KEY`, `RESEND_API_KEY`, `EMAIL_DAILY_GLOBAL_QUOTA` (`1500`), `EMAIL_PER_RECIPIENT_HOURLY_LIMIT` (`8`)

### Dedicated Mail Service (`mail-service/` on Vercel)
- `MAIL_RELAY_SECRET` (32+ chars, must match Render), `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`, `BUSINESS_NAME`, optional `BREVO_API_KEY`, `RESEND_API_KEY`, `MAIL_MAX_DRIFT_MS` (`60000`), `MAIL_RATE_LIMIT_PER_MIN` (`60`).

---

## 4. Automated Test & Build Commands

```powershell
# Backend unit, auth/OTP, checkout/COD abuse, race-condition, payment/webhook & DB tests
# (Uses isolated ephemeral local MongoDB on Windows + mock Razorpay + DISABLE_OUTBOUND_EMAIL=true)
cd server
npm test

# Dedicated Vercel Mail Service tests (HMAC auth, replay, CRLF guard, SMTP->Brevo failover)
cd ../mail-service
npm test
npm audit

# Frontend production bundle
cd ../client
npm run build
npm audit
```
