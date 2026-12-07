# Friends Collections — Dedicated Vercel Mail Service

Standalone Vercel serverless microservice built specifically so the Render backend can dispatch emails through **Nodemailer SMTP** cleanly without hitting Render's SMTP port restrictions, while keeping **Brevo** and **Resend** HTTP APIs as automatic fallback platforms.

## Security Model
- **Zero-trust HMAC-SHA256 authentication**: every `POST /api/send` request requires both `Authorization: Bearer <MAIL_RELAY_SECRET>` and an HMAC-SHA256 signature over `timestamp.nonce.rawBody` (`X-Mail-Timestamp`, `X-Mail-Nonce`, `X-Mail-Signature`), verified in constant time (`crypto.timingSafeEqual`).
- **Anti-replay window**: rejects requests older than 60 seconds and caches seen nonces.
- **Fail-closed secret check**: refuses traffic (`503`) if `MAIL_RELAY_SECRET` is unset or shorter than 32 characters.
- **Header-injection & payload guards**: strips CR/LF/NUL characters on headers, validates recipient email formats (`<= 5` recipients), caps HTML (`512 KB`) and attachments (`3` max), and enforces per-IP rate limiting.

## Deploy to Vercel (Mail Only)
1. Create a new Vercel project pointing to this repository with **Root Directory** set to `mail-service`.
2. Add environment variables in Vercel (see `.env.example`):
   - `MAIL_RELAY_SECRET` (at least 32+ random characters; must match Render)
   - `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`
   - Optional fallback platforms: `BREVO_API_KEY`, `RESEND_API_KEY`
3. In your **Render** backend environment, set:
   - `MAIL_RELAY_URL=https://<your-vercel-mail-domain>.vercel.app/api/send`
   - `MAIL_RELAY_SECRET=<exact same secret>`
   - Keep `BREVO_API_KEY` / `RESEND_API_KEY` on Render as fallback platforms if Vercel Mail Service is ever unreachable.
