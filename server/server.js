const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env') });
dotenv.config({ path: path.join(__dirname, '.env') });

const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const connectDB = require('./config/db');
const securityConfig = require('./config/securityConfig');
const errorHandler = require('./middleware/errorHandler');
const { generalLimiter, uploadStaticLimiter } = require('./middleware/rateLimiter');
const { isTrustedClientOrigin } = require('./utils/securityHelpers');

// Connect to MongoDB when run directly (test suites manage isolated DB connections)
if (require.main === module && process.env.NODE_ENV !== 'test') {
  connectDB();
}

const app = express();

// Security Hardening: Hide tech stack details & configure trusted proxy hops safely
app.disable('x-powered-by');
app.set('trust proxy', securityConfig.trustProxy);

// Security Headers via Helmet
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: false,
  frameguard: { action: 'deny' },
  noSniff: true,
  xssFilter: true,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  hsts: process.env.NODE_ENV === 'production' ? {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true
  } : false
}));

// Additional Security Policy Headers (Permissions-Policy)
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  next();
});

// CORS Configuration (denies untrusted origins cleanly via callback(null, false) without throwing 500 stack traces)
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || isTrustedClientOrigin(origin)) {
      return callback(null, true);
    }
    console.warn(`[CORS] Rejected untrusted origin: ${String(origin).slice(0, 120)}`);
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Idempotency-Key']
}));

// Global Rate Limiting
app.use('/api/', generalLimiter);

// Cookie Parser for secure HttpOnly session tokens
app.use(cookieParser());

// Body Parsing with size protection & raw body capture for payment webhooks
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// CSRF Defense for SameSite=None Cookie Auth:
// If a state-changing request carries an HttpOnly session cookie without a Bearer header,
// require a trusted Origin/Referer header AND reject form-urlencoded cross-site posts.
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path === '/payment/webhook') return next();

  const hasBearer = Boolean(req.headers.authorization && req.headers.authorization.startsWith('Bearer '));
  const hasSessionCookie = Boolean(req.cookies && req.cookies.token);

  if (hasSessionCookie && !hasBearer) {
    const originHeader = req.headers.origin || req.headers.referer || '';
    if (!originHeader || !isTrustedClientOrigin(originHeader)) {
      return res.status(403).json({
        message: 'Cross-site request rejected: missing or untrusted Origin header for cookie-authenticated session.'
      });
    }
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType.startsWith('application/x-www-form-urlencoded') || contentType.startsWith('text/plain')) {
      return res.status(415).json({
        message: 'Unsupported form content type for authenticated API requests.'
      });
    }
  }
  return next();
});

// NoSQL Injection & Prototype Pollution Sanitization (Strips operators starting with $ or containing ., and blocked prototype keys)
const sanitizeInput = (obj) => {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeInput);
  const sanitized = {};
  for (const [key, val] of Object.entries(obj)) {
    if (
      key.startsWith('$') ||
      key.includes('.') ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      continue; // strip dangerous MongoDB operators and prototype pollution vectors
    }
    sanitized[key] = sanitizeInput(val);
  }
  return sanitized;
};

app.use((req, res, next) => {
  if (req.body) req.body = sanitizeInput(req.body);
  if (req.query) req.query = sanitizeInput(req.query);
  if (req.params) req.params = sanitizeInput(req.params);
  next();
});

// HTTP Parameter Pollution (HPP) Protection
app.use((req, res, next) => {
  if (req.query) {
    for (const [k, v] of Object.entries(req.query)) {
      if (Array.isArray(v) && ['category', 'subcategory', 'gender', 'sort', 'tag', 'search', 'page', 'limit'].includes(k)) {
        req.query[k] = v[v.length - 1]; // normalize to latest string
      }
    }
  }
  next();
});

// Ultra-Fast Gzip/Brotli Compression
app.use(compression({ threshold: 1024 }));

// Cached active banner image list so missing /uploads/* paths never hammer MongoDB with per-404 regexes
let cachedBannerImages = [];
let cachedBannerImagesAt = 0;
const getCachedBannerImages = async () => {
  const now = Date.now();
  if (now - cachedBannerImagesAt < 60 * 1000) return cachedBannerImages;
  try {
    const Banner = require('./models/Banner');
    const docs = await Banner.find({}).select('image').lean();
    cachedBannerImages = docs.map((d) => String(d.image || '').toLowerCase()).filter(Boolean);
    cachedBannerImagesAt = now;
  } catch {}
  return cachedBannerImages;
};

// Serve uploaded files with high-speed caching & fallback
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  maxAge: '7d',
  etag: true
}));
app.use('/uploads', uploadStaticLimiter, async (req, res) => {
  const reqPath = req.path || '';
  const referer = req.headers.referer || '';
  const isBannerPath =
    reqPath.toLowerCase().includes('banner') ||
    referer.toLowerCase().includes('banner');

  let isBanner = isBannerPath;
  if (!isBanner) {
    const cleanPath = reqPath.replace(/^\/+/, '').toLowerCase();
    if (cleanPath) {
      const bannerImages = await getCachedBannerImages();
      if (bannerImages.some((img) => img.includes(cleanPath))) {
        isBanner = true;
      }
    }
  }

  const fallbackFile = isBanner ? 'fallback-banner.png' : 'card.png';
  const filePath = path.join(__dirname, 'uploads', fallbackFile);
  if (fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  }
  res.status(404).send('Not found');
});

// API Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/products', require('./routes/products'));
app.use('/api/categories', require('./routes/categories'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/payment', require('./routes/payment'));
app.use('/api/banners', require('./routes/banners'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/campaigns', require('./routes/campaigns'));
app.use('/api/cart', require('./routes/cart'));
app.use('/api/contact', require('./routes/contact'));
app.use('/api/security', require('./routes/security'));

const mongoose = require('mongoose');

// Helper to format uptime into human-readable duration
function getFormattedUptime(seconds) {
  const d = Math.floor(seconds / (3600 * 24));
  const h = Math.floor((seconds % (3600 * 24)) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

// Enterprise Health Check Handler
const healthCheckHandler = (req, res) => {
  const dbState = mongoose.connection.readyState;
  const isDbConnected = dbState === 1;

  const dbStateNames = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting'
  };

  const uptimeSeconds = Math.floor(process.uptime());
  const mem = process.memoryUsage();

  const healthData = {
    status: isDbConnected ? 'ok' : 'degraded',
    service: 'Friends Collections API',
    version: '1.0.0',
    environment: process.env.NODE_ENV || 'development',
    timestamp: new Date().toISOString(),
    uptime: {
      seconds: uptimeSeconds,
      formatted: getFormattedUptime(uptimeSeconds)
    },
    database: {
      status: dbStateNames[dbState] || 'unknown',
      connected: isDbConnected
    }
  };

  // Return 503 if database connection is down, otherwise 200 OK
  const statusCode = isDbConnected ? 200 : 503;
  res.status(statusCode).json(healthData);
};

// Health Check Routes (compatible with AWS, Render, Docker, Kubernetes, and uptime monitors)
app.get('/health', healthCheckHandler);
app.get('/healthz', healthCheckHandler);
app.get('/api/health', healthCheckHandler);
app.get('/api/healthz', healthCheckHandler);

// Root Endpoint: Return clean API Status & Endpoints overview (pure API mode)
app.get('/', (req, res) => {
  res.json({
    service: 'Friends Collections Backend API',
    status: 'online',
    version: '1.0.0',
    environment: process.env.NODE_ENV || 'production',
    api: '/api',
    health: '/api/health',
    frontend: process.env.CLIENT_URL || 'https://friends-collection.vercel.app',
    endpoints: {
      health: '/api/health',
      auth: '/api/auth',
      products: '/api/products',
      categories: '/api/categories',
      orders: '/api/orders',
      settings: '/api/settings',
      banners: '/api/banners',
      campaigns: '/api/campaigns'
    },
    timestamp: new Date().toISOString()
  });
});

// Catch-all handler for unmatched routes
app.use((req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
    return next();
  }
  res.status(404).json({
    error: 'Not Found',
    message: `Cannot ${req.method} ${req.originalUrl}. Visit / for API service status.`,
    apiDocs: '/'
  });
});

// Global Error Handler
app.use(errorHandler);

// Process-level unhandled exception & rejection safety nets
if (require.main === module) {
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection:', reason?.message || reason);
  });

  const PORT = process.env.PORT || 5000;
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚀 Friends Collections Server running on port ${PORT}`);
    console.log(`   Environment: ${process.env.NODE_ENV}`);
    console.log(`   API: http://localhost:${PORT}/api`);
    console.log(`   Frontend: ${process.env.CLIENT_URL || 'Integrated SPA'}\n`);
  });

  // Graceful shutdown on SIGTERM / SIGINT (for container / cloud host restarts)
  let shuttingDown = false;
  const handleGracefulShutdown = (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n🛑 ${signal} received. Initiating graceful server shutdown...`);
    const forceTimer = setTimeout(() => process.exit(exitCode || 1), 8000);
    if (forceTimer.unref) forceTimer.unref();
    server.close(async () => {
      console.log('HTTP server closed.');
      try {
        await mongoose.connection.close(false);
        console.log('MongoDB connection cleanly closed.');
      } catch (e) {
        console.error('Error closing MongoDB connection:', e);
      }
      process.exit(exitCode);
    });
  };

  process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception (shutting down safely):', err?.message || err);
    handleGracefulShutdown('uncaughtException', 1);
  });

  process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM', 0));
  process.on('SIGINT', () => handleGracefulShutdown('SIGINT', 0));
}

module.exports = app;
module.exports.app = app;
