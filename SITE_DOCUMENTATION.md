# Friends Collections — Complete Site & System Documentation

Complete reference documenting every customer-facing page, administrative module, backend API route, database schema, security capability, and deployment component in **Friends Collections**.

---

## 1. Repository Layout

```text
loki/
├── client/                  # React 19 + Vite 8 + Tailwind CSS storefront & Admin Panel (Vercel)
├── server/                  # Node.js + Express 4.21 + Mongoose 8.7 REST API (Render)
├── mail-service/            # Standalone Nodemailer + HTTP-fallback Vercel Mail Relay
├── render.yaml              # Render web service blueprint
├── vercel.json              # Root Vercel rewrite & CSP headers config
├── .env.example             # Environment variable template
├── README.md                # Quick-start & documentation index
├── SITE_DOCUMENTATION.md    # Full application & API specification (this file)
├── SECURITY_GUIDE_FOR_USERS.md
└── SECURITY_DEVELOPER_GUIDE.md
```

---

## 2. Storefront Features & Customer Routes (`client/`)

| Route | Component | Capabilities (Old & New) |
| :--- | :--- | :--- |
| `/` | [`Home.jsx`](./client/src/pages/Home.jsx) | Hero carousel/banners (multi-slide, dynamic settings), homepage curated sections (categories, trending, new drops), department visibility filtering, lazy-loaded storefront sections, announcement bar, boutique location & WhatsApp support links. |
| `/shop` | [`Shop.jsx`](./client/src/pages/Shop.jsx) | Product catalog with department (`women`, `men`, `kids`, `unisex`), parent/sub-category tree filtering, price sorting/range, in-stock filter, tag filter, typo-tolerant fuzzy search & autocomplete (`SearchAutocomplete.jsx` backed by [`fuzzySearch.js`](./server/utils/fuzzySearch.js)), horizontal scrolling carousels, and paginated/infinite loading. |
| `/product/:slug` | [`ProductDetail.jsx`](./client/src/pages/ProductDetail.jsx) | Multi-photo gallery + lightbox, color swatch & size variant stock switching, variant pricing/GST display, WhatsApp inquiry link, **Back-in-Stock Waitlist** modal ([`NotifyModal.jsx`](./client/src/components/NotifyModal.jsx)), related dresses, Add to Bag & Express Buy. |
| `/cart` | [`Cart.jsx`](./client/src/pages/Cart.jsx) | Live DB stock sync ([`CartContext.jsx`](./client/src/context/CartContext.jsx)), out-of-stock item isolation & waitlist trigger, quantity controls (clamped safely), dynamic free-shipping progress bar, item-specific/global GST preview, confirmation dialogs. |
| `/checkout` | [`Checkout.jsx`](./client/src/pages/Checkout.jsx) | Guest & signed-in express checkout, saved-address picker & editor ([`AddressModal.jsx`](./client/src/components/AddressModal.jsx)), secondary phone & optional GSTIN billing, **Razorpay** online checkout (Cards/UPI/Netbanking), **Cash on Delivery (COD)**, **new**: request idempotency keys (`idempotencyKey`, rotated safely on payment retry) & inline **Mail OTP confirmation** when high-risk COD challenges trigger. |
| `/order-success/:orderId` | [`OrderConfirmation.jsx`](./client/src/pages/OrderConfirmation.jsx) | Order summary, payment status badge, instant tax invoice download, WhatsApp sharing, direct tracking link. |
| `/track`, `/track/:orderId` | `TrackRedirect` $\rightarrow$ [`Account.jsx`](./client/src/pages/Account.jsx) | Redirects legacy tracking links directly into the unified Orders & Tracking portal in `Account.jsx` (phone-verified guest Tax Invoice PDF download, PII masking for unverified lookups, timeline history & courier tracking URL). |
| `/invoice/:orderId` | [`InvoicePage.jsx`](./client/src/pages/InvoicePage.jsx) | Printable HTML Tax Invoice preview ([`InvoiceView.jsx`](./client/src/components/InvoiceView.jsx)) with GST breakup (CGST/SGST) and server PDF export. |
| `/account`, `/account/orders` | [`Account.jsx`](./client/src/pages/Account.jsx) | Customer profile editor ([`EditProfileModal.jsx`](./client/src/components/EditProfileModal.jsx)), dual-OTP email change flow, saved addresses CRUD, past orders filter/search, authenticated phone order lookup, sign-out all devices (`/logout-all`). |
| `/login`, `/register`, `/forgot-password`, `/verify-email` | Auth pages + [`AuthModal.jsx`](./client/src/components/AuthModal.jsx) | Email+password login, Google OAuth ([`GoogleAuthButton.jsx`](./client/src/components/GoogleAuthButton.jsx)), passwordless 6-digit email OTP login, account email verification, OTP forgot-password reset. |
| `/about`, `/contact`, `/privacy`, `/terms`, `/returns` | Informational & Legal pages | Store heritage story, contact inquiry form with confirmation email dispatch, Privacy Policy, Terms of Service, Return/Refund policy. |

---

## 3. Admin Control Panel (`/admin`, Protected by `auth` + `admin`)

Desktop/laptop `lg+` layout is preserved alongside newly added `lg:hidden` responsive card layouts for mobile & tablet viewports:

| Route | Manager | Capabilities (Old & New) |
| :--- | :--- | :--- |
| `/admin` | [`Dashboard.jsx`](./client/src/admin/Dashboard.jsx) | Revenue/order KPI cards, live status breakdown, Department Visibility toggles (`Women`, `Men`, `Kids`), quick status update on recent orders (responsive cards on `<lg`), links to core hubs. |
| `/admin/orders` | [`OrderManager.jsx`](./client/src/admin/OrderManager.jsx) | Search & status/payment filters, mobile/tablet order cards + desktop table, order detail modal with AWB tracking & WhatsApp notification generator, PDF invoice download, **new**: **COD Security & Risk Moderation** panel (`Confirm COD Order`, `Disable Customer COD`, `Delivery Outcome`: `none`/`delivered`/`rto`/`refused`). |
| `/admin/products` | [`ProductManager.jsx`](./client/src/admin/ProductManager.jsx) | Create/edit/delete dresses, Cloudinary 3:4 image uploads, color swatches & size variant matrix stock/pricing, per-product GST rate override, quick visibility & COD toggles, waitlisted subscriber blast trigger, mobile/tablet cards (`<lg`). |
| `/admin/categories` | [`CategoryManager.jsx`](./client/src/admin/CategoryManager.jsx) | Department & parent/sub-category hierarchy CRUD, toggle individual category or entire department visibility, expandable nested dress drawer, responsive cards (`<lg`). |
| `/admin/banners` | [`BannerManager.jsx`](./client/src/admin/BannerManager.jsx) | Upload up to 5 hero slides, reorder priorities, configure carousel transition/interval, sync hero copy. |
| `/admin/campaigns` | [`CampaignManager.jsx`](./client/src/admin/CampaignManager.jsx) | Rich HTML festive email builder, preset templates, coupon & CTA config, sanitized live preview (`mobile`/`desktop`), test email & bulk blast to customers/subscribers, mobile/tablet campaign cards (`<lg`). |
| `/admin/settings` | [`SettingsManager.jsx`](./client/src/admin/SettingsManager.jsx) | Homepage curation shortcut ([`HomepageCurationManager.jsx`](./client/src/admin/HomepageCurationManager.jsx)), announcement bar, shipping threshold & fee, boutique contact info, theme customization, department visibility. |
| `/admin/invoice` | [`InvoiceSettingsManager.jsx`](./client/src/admin/InvoiceSettingsManager.jsx) | Store legal/GSTIN details, primary/accent invoice colors, real-time sample Tax Invoice preview & PDF download, Email-OTP protected digital signature upload/removal (raster images only). |

---

## 4. Backend API Directory (`server/routes/`)

- **Auth (`/api/auth`)**: `POST /register`, `/login`, `/google`, `/request-token`, `/verify-token`, `/verify-email-token`, `/resend-verification`, `/forgot-password-request`, `/forgot-password-verify`, `/logout`, `/logout-all`; `GET /me`; `PUT /profile`; `POST /request-email-change`, `/verify-email-change`, `/cancel-email-change`; `POST/PUT/DELETE /address`.
- **Catalog (`/api/products`, `/api/categories`, `/api/banners`)**: Cached public list/tree/detail/search/suggestions ([`fuzzySearch.js`](./server/utils/fuzzySearch.js))/homepage-bundle endpoints + `auth + admin` CRUD, image uploads, stock/visibility/COD toggles, and banner reordering.
- **Cart (`/api/cart`)**: `POST /validate` (public stock/price validation) + authenticated `GET /`, `POST /sync`, `PUT /`, `DELETE /`.
- **Orders (`/api/orders`)**: `POST /` (COD order creation with risk/idempotency), `POST /cod-otp` (mail OTP), `POST /:orderId/cancel` (owner/verified-email/guest-phone verified cancel), `GET /track/:orderId`, `GET /my`, `GET /by-phone/:phone` (`auth`, restricted to owned `user._id` / verified `email`), `GET /:orderId/invoice.pdf` & `/invoice/:orderId/pdf`, `GET/POST /invoice/sample/pdf` (`auth + admin`), `GET /admin/stats`, `GET /admin/all`, `GET /admin/:id`, `PUT /admin/:id/status` (enum-validated, re-deducts stock if un-cancelled), `PUT /admin/:id/cod-review`.
- **Payments (`/api/payment`)**: `GET /razorpay-key`, `POST /create-order` (reuses matching `idempotencyKey` pending drafts), `POST /verify`, `POST /failure`, `POST /webhook` (Razorpay signature + replay guard + >2m stale lock recovery), `POST /admin/refund/:orderId` (`auth + admin`, supports cumulative partial refunds & full-refund auto-cancel/restock).
- **Security & Moderation (`/api/security`)** *(new)*: `GET /admin/policy`, `GET /admin/risk-profiles`, `POST /admin/risk-profiles`, `DELETE /admin/risk-profiles/:id`, `GET /admin/audit-logs`.
- **Settings, Campaigns, Notifications, Contact**: `/api/settings*`, `/api/campaigns/admin*`, `/api/notifications*`, `/api/contact*`.

---

## 5. MongoDB Collections (`server/models/`)

- **Original Collections**: `User`, `Product`, `Category`, `Order`, `PaymentDraft`, `Banner`, `Campaign`, `Settings`, `VerificationToken`, `NotificationSubscription`, `Inquiry`.
- **Security Collections Added**:
  - [`RiskProfile`](./server/models/RiskProfile.js): Tracks normalized phone/email/address risk metrics (`codOrderCount`, `cancelledCount`, `rtoCount`, `refusedDeliveryCount`, `codDisabled`, `isFlagged`, `isBlocked`, `cooldownUntil`).
  - [`AuditLog`](./server/models/AuditLog.js): Records redacted administrative and security events with a 90-day automatic MongoDB TTL index on `createdAt`.
  - [`WebhookEvent`](./server/models/WebhookEvent.js): Unique `(provider, eventId)` TTL ledger for webhook idempotency & replay prevention.

---

## 6. Email Delivery Microservice (`mail-service/`)

Dedicated Vercel project allowing Render-hosted backend instances to send via Nodemailer SMTP cleanly with automatic fallback to **Brevo** and **Resend** HTTP APIs (`MAIL_RELAY_URL` $\rightarrow$ `BREVO_API_KEY` $\rightarrow$ `RESEND_API_KEY` $\rightarrow$ local SMTP). See [`mail-service/README.md`](./mail-service/README.md) for setup instructions.
