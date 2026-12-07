# Friends Collections — Developer Security Reference

Technical security documentation covering implemented defenses, attacker techniques mitigated, architecture, configuration, and automated test suites across `server/`, `client/`, and `mail-service/`.

---

## 1. Security Architecture Summary

| Layer | Key Modules | Purpose |
| :--- | :--- | :--- |
| **Gateway, CSP, HSTS & CSRF** | [`server/server.js`](./server/server.js), [`vercel.json`](./vercel.json), [`client/vercel.json`](./client/vercel.json), [`mail-service/vercel.json`](./mail-service/vercel.json) | `trust proxy`, Helmet headers, `Strict-Transport-Security`, strict CSP (without `script-src 'unsafe-inline'`, `form-action 'self'`, `object-src 'none'`, `frame-ancestors 'none'`), CSRF origin guard for cookie-authenticated mutations lacking Bearer tokens, strict CORS allowlist, HPP protection, cached `/uploads` fallback under `uploadStaticLimiter`, graceful shutdown on `uncaughtException`, and `$` / `.` / `__proto__` / `constructor` / `prototype` input stripping. |
| **Centralized Thresholds & DB** | [`server/config/securityConfig.js`](./server/config/securityConfig.js), [`server/config/db.js`](./server/config/db.js) | Fail-closed `JWT_SECRET` & `OTP_HASH_SECRET` in production; all OTP, auth lockout, COD, quantity, duplicate-window, CAPTCHA, email quota, and rate-limit rules configurable via env vars; public DNS override gated behind `USE_PUBLIC_DNS_FALLBACK=true` with no hardcoded Atlas hosts. |
| **Input & Sanitization Helpers** | [`server/utils/securityHelpers.js`](./server/utils/securityHelpers.js), [`client/src/utils/formatters.js`](./client/src/utils/formatters.js) | Phone/PIN/address/email normalizers, HMAC-SHA256 OTP hashing (`verifyOtpHash`), CRLF header stripping, ReDoS `escapeRegex`, `parsePagination`, hardened `sanitizeCampaignHtml`, `DOMParser`-based client `sanitizeRichHtml`, and `sanitizeHttpUrl` / `sanitizeSafeUrl`. |
| **Typo-Tolerant Fuzzy Search** | [`server/utils/fuzzySearch.js`](./server/utils/fuzzySearch.js), [`server/controllers/productController.js`](./server/controllers/productController.js) | Cached active-only in-memory catalog index with bounded edit distance (`<= 2`) and `ObjectId` filter validation so spelling mistakes (`umbe` / `umberla`) resolve cleanly without expensive regex DB scans. |
| **Risk & COD Engine** | [`server/utils/riskEngine.js`](./server/utils/riskEngine.js), [`server/models/RiskProfile.js`](./server/models/RiskProfile.js) | Multi-signal checkout risk scoring (phone, email, address fingerprint, order value, velocity, RTO/refusal history) + admin moderation flags + conditional Turnstile check. |
| **Authoritative Pricing & OCC Stock** | [`server/utils/orderPricing.js`](./server/utils/orderPricing.js), [`server/utils/inventoryManager.js`](./server/utils/inventoryManager.js) | Server-only DB prices/GST/shipping computation, positive integer qty validation, active product checks, atomic `$inc` stock deduction and one-time `stockRestored` restocking. |
| **Rate Limiting & Concurrency** | [`server/middleware/rateLimiter.js`](./server/middleware/rateLimiter.js) | Bounded `MemoryRateLimitStore` (50k-key cap with expired-purge + oldest-key LRU eviction), separate email/phone OTP limiters, `loginIpLimiter` & `otpVerifyIpLimiter`, in-flight concurrency guards, `Retry-After` `429` (no untrusted body `sessionId` bypass). |
| **Upload Validation** | [`server/middleware/upload.js`](./server/middleware/upload.js) | `validateUploadedImages` inspects buffer magic bytes (`JPEG`, `PNG`, `WEBP`, `GIF`) + `sharp().metadata()` dimensions (`<= 10000px`), rejecting disguised scripts/SVGs. |
| **Audit Logging** | [`server/models/AuditLog.js`](./server/models/AuditLog.js), [`server/utils/auditLogger.js`](./server/utils/auditLogger.js) | Redacted audit trail with a 90-day MongoDB TTL index for failed lockouts, blocked COD/payments, refunds, product/stock/setting mutations, and risk overrides. |
| **Vercel Mail Relay** | [`mail-service/lib/security.js`](./mail-service/lib/security.js), [`mail-service/api/send.js`](./mail-service/api/send.js), [`mail-service/lib/providers.js`](./mail-service/lib/providers.js) | Bearer secret + SHA-256 constant-time HMAC-SHA256(`${timestamp}.${nonce}.${rawBody}`) verified before rate limiting, 60s drift + 10k-entry nonce anti-replay, 6 MB payload guard, header/email sanitization, and SMTP $\rightarrow$ Brevo $\rightarrow$ Resend failover. |

---

## 2. Attacker Techniques & Mitigations Matrix

1. **Automated Guest COD Floods & Shared-IP Collateral Risk**:
   - *Mitigation*: Compound limiters (`codOrderIpLimiter`, `codOrderLimiter`, `checkoutLimiter`, `createConcurrencyLimiter`), multi-signal risk scoring across normalized 10-digit Indian phone + `addressFingerprint` + `RiskProfile` rather than IP-only blocking, `idempotencyKey` unique sparse index on `Order`, and `duplicateOrderWindowMinutes` identical fingerprint check (`409 Conflict`).
2. **Cart Price / Shipping / Tax / Quantity Tampering**:
   - *Mitigation*: `buildVerifiedOrderPricing` ignores client `price`, `totalAmount`, `shippingCharge`, and `gstRate`. Enforces `Number.isInteger(qty) && qty >= 1`, `maxQtyPerItem`, `maxTotalQtyPerOrder`, and `product.isActive !== false`.
3. **Payment Forgery, Amount Mismatch, Stale Locks, Partial Refunds & Webhook Replay / Races**:
   - *Mitigation*: [`server/routes/payment.js`](./server/routes/payment.js) enforces constant-time HMAC signature verification (`timingSafeEqual`), fetches payment status/currency/order match from Razorpay API, verifies `payment.amount === draft.grandTotalPaise`, binds `razorpayPaymentId` uniquely to one order, reuses matching pending drafts by `idempotencyKey`, acquires an atomic `PaymentDraft` lock (`pending` $\rightarrow$ `processing`, with >2-minute stale `processing` recovery) to serialize concurrent `/verify` and `/webhook` calls, enforces fail-closed webhook HMAC validation + [`WebhookEvent`](./server/models/WebhookEvent.js) unique `eventId` deduplication, links guest orders only by verified email, and tracks cumulative `refundAmount` so partial refunds do not prematurely cancel orders or restore all stock.
4. **Inventory Race Conditions & Double Restocking**:
   - *Mitigation*: `deductOrderStockAtomically` uses conditional MongoDB updates; cancellation and full-refund handlers use an atomic `{ stockRestored: { $ne: true } }` guard before calling `restoreOrderItemsAtomically`, and `updateOrderStatus` validates status/payment enums and re-deducts stock atomically if an admin un-cancels a `stockRestored` order.
5. **OTP Brute Force, Account Enumeration, OAuth Audience & Email Bombing**:
   - *Mitigation*: All OTPs stored as HMAC-SHA256 digests in [`VerificationToken`](./server/models/VerificationToken.js) (never plaintext, no `debugCode` responses) and consumed via atomic `findOneAndUpdate`; 60s uniform resend cooldown (`nonEnumCooldownMap`); 5-minute TTL; 5-attempt invalidation; account lockout (`failedLoginAttempts` / `lockUntil`, with `admin` login deterministic by `ADMIN_EMAIL` and exempt from global lockouts); generic `200` responses on `/register`, `/request-token`, `/resend-verification`, and `/forgot-password-request`; `tokenVersion` bump + cookie clearing (`getClearCookieOptions`) on password reset / logout; fail-closed Google OAuth (`503` when `GOOGLE_CLIENT_ID` is unset/placeholder + strict `aud` enforcement with 5s fetch timeouts); daily global and bounded per-recipient hourly email caps + CRLF stripping + validated comma/array recipients in [`emailService.js`](./server/utils/emailService.js).
6. **IDOR, PII Leaks, ReDoS / Injection, Invoice Signature Gate & Mass Assignment**:
   - *Mitigation*: [`errorHandler.js`](./server/middleware/errorHandler.js) strips stack traces and internal error details in production; `/health` omits DB hostname; authenticated order lookups/cancellations/invoices ([`orderController.js`](./server/controllers/orderController.js)) restrict access strictly to owned `user._id` or verified `email` (no cross-user unverified `user.phone` access and no mobile SMS OTP needed); `/orders/track/:orderId` & guest invoice downloads verify `orderId` + exact billing phone and mask `name`, `street`, `email`, `phone`, `gstNumber` for unverified callers; `POST/GET /orders/invoice/sample/pdf` requires `auth + admin` and validates `signatureImage` strictly inside `server/uploads`; `escapeRegex`, `ObjectId` format checks, and `parsePagination` guard queries; `ALLOWED_SETTINGS_KEYS` in [`settingsController.js`](./server/controllers/settingsController.js) blocks arbitrary keys, preserves `signatureImage`/`signatureUpdatedAt` against un-verified `PUT /invoiceSettings` overwrites, and calls `invalidateInvoiceSettingsCache()`; `sanitizeVariant` prevents variant object spread mass assignment.
7. **Stored / Reflected XSS, Iframe Sandbox & File Upload Spoofing**:
   - *Mitigation*: Hardened `sanitizeCampaignHtml` (iterative tag stripping, entity-decoded URL schemes, CSS `expression()` filtering, `/` attribute separators) + `sanitizeHttpUrl` applied on backend campaigns, banners, existing product images, order tracking URLs, and [`DOMParser` `sanitizeRichHtml`](./client/src/utils/formatters.js) in [`CampaignManager.jsx`](./client/src/admin/CampaignManager.jsx); `allow-same-origin` removed from Google Maps `iframe` sandbox in [`Contact.jsx`](./client/src/pages/Contact.jsx); SVG uploads blocked in both UI and `validateUploadedImages`.

---

## 3. Environment Variables Reference

### Render Backend (`server/`)
- **Core Auth & Secrets**: `MONGODB_URI`, `JWT_SECRET` (required in prod), `ADMIN_JWT_EXPIRE` (`1d`), `JWT_EXPIRE` / `JWT_EXPIRY` (`7d`), `OTP_HASH_SECRET` (required in prod), `GOOGLE_CLIENT_ID`, `TRUST_PROXY` (`1`), `USE_PUBLIC_DNS_FALLBACK` (`false`)
- **OTP & Login**: `OTP_TTL_MINUTES` (`5`), `OTP_RESEND_COOLDOWN_SECONDS` (`60`), `OTP_MAX_ATTEMPTS` (`5`), `OTP_MAX_REQUESTS_PER_WINDOW` (`3`), `OTP_REQUEST_WINDOW_MINUTES` (`15`), `OTP_IP_HOURLY_LIMIT` (`15`), `OTP_IP_DAILY_LIMIT` (`40`), `AUTH_MAX_FAILED_LOGINS` (`5`), `AUTH_ACCOUNT_LOCK_MINUTES` (`15`)
- **Checkout & COD**: `COD_ENABLED` (`true`), `COD_MAX_AMOUNT_INR` (`10000`), `COD_MAX_ACTIVE_ORDERS` (`3`), `COD_MAX_ORDERS_PER_PHONE_24H` (`3`), `COD_REQUIRE_OTP_RISK_SCORE` (`35`), `COD_ALWAYS_REQUIRE_GUEST_OTP` (`false`), `COD_MANUAL_REVIEW_RISK_SCORE` (`55`), `COD_BLOCK_RISK_SCORE` (`85`), `COD_MAX_RTO_REFUSALS` (`2`), `COD_BLOCKED_PINCODES`, `CHECKOUT_MAX_QTY_PER_ITEM` (`10`), `CHECKOUT_MAX_TOTAL_QTY` (`25`), `CHECKOUT_DUPLICATE_WINDOW_MINUTES` (`10`)
- **Payments & Captcha**: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `TURNSTILE_ENABLED`, `TURNSTILE_SECRET_KEY`, `TURNSTILE_SITE_KEY`
- **Mail Relay & Fallback**: `MAIL_RELAY_URL`, `MAIL_RELAY_SECRET`, `BREVO_API_KEY`, `RESEND_API_KEY`, `EMAIL_DAILY_GLOBAL_QUOTA` (`1500`), `EMAIL_PER_RECIPIENT_HOURLY_LIMIT` (`8`)

### Dedicated Mail Service (`mail-service/` on Vercel)
- `MAIL_RELAY_SECRET` (32+ chars, must match Render), `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`, `BUSINESS_NAME`, optional `BREVO_API_KEY`, `RESEND_API_KEY`, `MAIL_MAX_DRIFT_MS` (`60000`), `MAIL_RATE_LIMIT_PER_MIN` (`60`).

---

## 4. Automated Test & Build Commands

```powershell
# Backend (11 automated tests: unit/XSS/fuzzy-search, auth/OTP/Google fail-closed, checkout/COD, race, abuse, payment/partial-refund & DB/settings)
# Uses isolated ephemeral local MongoDB on Windows + mock Razorpay + DISABLE_OUTBOUND_EMAIL=true
cd server
npm test

# Dedicated Vercel Mail Service (HMAC auth, anti-replay, CRLF guard, SMTP->Brevo failover)
cd ../mail-service
npm test
npm audit

# Frontend production bundle (554 modules, strict CSP compatibility)
cd ../client
npm run build
npm audit
```
