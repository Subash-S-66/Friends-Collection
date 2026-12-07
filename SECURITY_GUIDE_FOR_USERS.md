# Friends Collections — Security & Fraud Protection Guide (For Store Owners & Non-Technical Users)

Welcome! You do **not** need any programming knowledge to understand this guide. This document explains, in plain everyday language, how **Friends Collections** protects your boutique, your money, your stock, and your customers from hackers, spammers, and fake-order bots.

---

## 1. How Your Store Protects Against Fake Orders & COD Bots

Attackers sometimes use automated bots to place hundreds of fake **Cash on Delivery (COD)** orders to lock up your dress stock or waste shipping money. Here is how your site stops them automatically:

| Attack / Trick | What Bad Actors Try to Do | How Friends Collections Stops It Automatically |
| :--- | :--- | :--- |
| **Bot Flooding / Spam Orders** | A bot tries to place 50–100 COD orders in seconds. | Speed limits block rapid repeated attempts from the same phone number, session, email, or network and ask the sender to slow down. |
| **Double-Click / Retry Duplicates** | Clicking "Place Order" multiple times or re-sending the same order to get free extra items. | Every checkout has a unique tracking stamp (Idempotency Key). Identical orders placed within 10 minutes are automatically blocked so the same order is never created twice. |
| **Fake / Random Phone & Address** | Entering fake numbers like `1234567890` or incomplete PIN codes so couriers can never deliver. | The server only accepts valid 10-digit Indian mobile numbers (starting with 6–9) and real 6-digit Indian PIN codes. |
| **Too Many Open COD Orders** | Ordering 10 expensive dresses on COD across multiple orders with no intention of paying. | Customers are capped (default **₹10,000** per COD order and maximum **3** unpaid active COD orders at a time). Higher orders must use online payment. |
| **Repeat Refusers / RTO Troublemakers** | A customer repeatedly refuses COD parcels on delivery (causing Return-To-Origin courier losses). | Whenever an admin marks a COD order as `rto` or `refused`, the store remembers that phone number and address. After repeated refusals, COD is automatically turned off for them and they are asked to pay online. |
| **Suspicious Risk Check (Email OTP)** | High-risk guest COD orders (e.g., flagged phone, high velocity, unusual quantity). | Without requiring mobile SMS, the site can pause that suspicious COD order and ask the shopper to enter a **6-digit verification code sent to their email** before the order is accepted. |
| **Shared Wi-Fi Safety** | Multiple real shoppers at a college, office, or family home sharing one internet IP. | The store checks multiple signals (phone number + address + history), so legitimate customers on shared Wi-Fi are not permanently blocked just because of one IP address. |

---

## 2. How Payments & Prices Are Protected

| Attack / Trick | What Hackers Try to Do | How Friends Collections Stops It |
| :--- | :--- | :--- |
| **Changing the Price in Browser** | Using browser developer tools to change a ₹3,499 saree to ₹1 or shipping to ₹0 before paying. | Your backend **ignores** all prices, totals, shipping fees, and tax numbers sent by the customer's browser. It looks up the real price directly from your database every time. |
| **Negative or Decimal Quantities** | Sending `-5` dresses or `0.1` dress to make the bill negative or add free stock. | Only whole positive numbers (1, 2, 3...) up to safe per-order caps are allowed. Hidden/disabled products also cannot be ordered. |
| **Fake "Payment Success" Screen** | Faking a Razorpay success popup or opening the confirmation link without paying. | Orders are **never** confirmed from the browser alone. The backend checks Razorpay's encrypted mathematical signature **and** calls Razorpay directly to confirm the exact rupee amount was actually paid in `INR`. |
| **Paying ₹10 for a ₹2,000 Order** | Paying a smaller amount on another order and sending that payment receipt. | The server verifies the exact rupee/paise match against what was expected and blocks reusing one payment for multiple orders. |
| **Fake Razorpay Webhooks / Replays** | Sending fake automated Razorpay notifications to mark unpaid orders as paid, or replaying a notification twice. | Every webhook must carry Razorpay's secret signature, and each notification ID is stored so duplicates can never run twice. |
| **Race Condition / Overselling Last Dress** | Two shoppers click "Buy" at the exact same millisecond when only 1 dress is left in stock. | Stock deduction uses an atomic database lock—only **one** shopper wins the last piece, and the other gets a polite out-of-stock message. Stock is never oversold below zero. |
| **Unauthorized Refunds & Partial Refunds** | A regular user trying to call a refund URL, or a partial refund accidentally cancelling the whole order. | Refunds can **only** be triggered by a signed-in Store Admin (or from your Razorpay Dashboard). **Partial refunds** record only the refunded amount without cancelling active orders or wrongly putting dresses back into stock, while full refunds cancel and restore stock cleanly once. |
| **Database-Safe Typo-Tolerant Search** | Attackers typing giant nonsense searches (`((a+)+)+`) to slow down or crash the database while shoppers just want spelling forgiveness (`umbe` / `umberla` $\rightarrow$ `Umbrella`). | Search runs against an optimized cached catalog index with strict regex escaping and length limits, so honest spelling mistakes find the right dress instantly without overloading your server or database. |

---

## 3. How Accounts, Logins, Emails & Customer Data Are Protected

- **Encrypted Passwords**: Passwords are scrambled using `bcrypt` before saving. Even if someone viewed the database, they cannot read user passwords.
- **Scrambled (Hashed) OTPs**: Verification codes (login OTPs, password reset codes, email-change OTPs, invoice signature OTPs, and COD OTPs) are stored **scrambled**, never in plain numbers, and never shown in responses.
- **Anti-Spam OTP & Email Protection**:
  - Shoppers must wait **60 seconds** before requesting another OTP.
  - OTPs expire in **5 minutes**, and **5 wrong guesses** permanently lock that code.
  - After **5 failed password attempts**, an account locks temporarily for **15 minutes** to block password-guessing bots.
  - Resetting a password logs out all older browser/phone sessions automatically.
  - Attackers cannot tell whether someone else's email has an account on your site when checking Register or Forgot Password.
  - Daily email quotas stop spammers from burning your email sending credits.
- **Customer Privacy, No Phone-Number Hijacking & Anti-Scraping**:
  - Anyone opening an order tracking page without signing in or verifying the order ID + billing phone number sees **masked** contact details (`****` for address/phone/name).
  - Signed-in shoppers can only look up or cancel orders that belong to their own **account ID or verified email**—someone else cannot attach an unverified mobile number to view, invoice-download, or cancel another customer's order (and **no mobile SMS OTP is required**).
  - Full PDF invoices can only be downloaded by the signed-in owner (by account/verified email), a guest presenting the matching Order ID + billing phone, or an Admin.
  - Only **real image files** (`.jpg`, `.png`, `.webp`, `.gif`) pass upload checks—fake files like scripts disguised as photos are blocked automatically.
- **Browser & Script Protection (CSP + HSTS + 90-Day Audit Cleanup)**:
  - Your storefront enforces strict **Content Security Policy (CSP)** (blocking unauthorized inline scripts and third-party framing/clickjacking) and **HTTPS HSTS** headers.
  - Security audit logs automatically rotate after **90 days** so old logs never fill up your database.

---

## 4. What You Can Control Directly from the Admin Panel (No Coding Needed)

1. **Confirm or Block COD per Customer ([Admin → Customer Orders](./client/src/admin/OrderManager.jsx))**:
   - Open any COD order's **Details** modal to see whether Email OTP was verified or if manual review is flagged.
   - Click **Confirm COD Order** once verified with the buyer on phone/WhatsApp.
   - Mark final **Delivery Outcome** (`delivered`, `rto`, `refused`). Repeated `rto`/`refused` outcomes automatically restrict future COD for that customer.
   - Click **Disable Customer COD** anytime to force a risky buyer to pay online in the future.
2. **Allow/Disallow COD per Dress ([Admin → Items & Products](./client/src/admin/ProductManager.jsx))**:
   - Toggle **COD Allowed / No COD** on expensive or custom-made dresses with one click.
3. **Hide Departments Instantly ([Admin → Dashboard](./client/src/admin/Dashboard.jsx) / Settings)**:
   - Turn Women, Men, or Kids studios ON/OFF across the entire storefront.
4. **Authorized Tax Invoice Signature ([Admin → Tax Invoice Settings](./client/src/admin/InvoiceSettingsManager.jsx))**:
   - Changing or removing the authorized invoice signature requires a **6-digit Admin Email OTP**. Even general invoice settings saves (`PUT /api/settings/admin/invoiceSettings`) are blocked on the server from altering the saved signature without that Email OTP.
5. **Works Smoothly on Phone, Tablet & Laptop**:
   - Every Admin manager keeps your full laptop/desktop layout while automatically switching wide tables into clean mobile/tablet cards on smaller screens.

---

## 5. Dedicated Vercel Mail Service & Fallback

Render's free hosting tier blocks outgoing email server ports (Nodemailer SMTP). To guarantee OTPs and order emails always arrive reliably:
- Your project includes a separate **`mail-service/`** folder built to deploy on **Vercel** just for sending emails via Nodemailer.
- Only your own Render server (using a private shared cryptographic password + rotating signature) can send mail through it—no outsider can abuse it.
- If the Vercel Mail Service is ever unavailable, your Render backend automatically falls back to **Brevo** and **Resend** so customer emails are never lost.
