const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const MONGOD_CANDIDATES = [
  'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe'
];

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function findMongodExecutable() {
  for (const p of MONGOD_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return 'mongod';
}

function waitForPort(port, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.end();
        resolve();
      });
      sock.on('error', () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for mongod on port ${port}`));
        } else {
          setTimeout(attempt, 100);
        }
      });
    };
    attempt();
  });
}

/**
 * Starts a hermetic isolated test environment (local ephemeral mongod + Express HTTP server).
 */
async function setupTestEnv({ disableRateLimits = 'true' } = {}) {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-jwt-secret-key-at-least-32-chars-long';
  process.env.OTP_HASH_SECRET = 'test-otp-hmac-secret-key-32-chars';
  process.env.RAZORPAY_KEY_ID = 'rzp_test_friends_collection';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_1234567890';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_secret_0987654321';
  process.env.DISABLE_OUTBOUND_EMAIL = 'true';
  process.env.DISABLE_RATE_LIMITS = disableRateLimits;
  process.env.CLIENT_URL = 'http://localhost:5173';

  const port = await findFreePort();
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-sec-test-'));
  const mongodBin = findMongodExecutable();

  const mongodProc = spawn(
    mongodBin,
    ['--dbpath', dbPath, '--port', String(port), '--bind_ip', '127.0.0.1'],
    { stdio: 'ignore' }
  );

  await waitForPort(port);
  await mongoose.connect(`mongodb://127.0.0.1:${port}/fc_security_test`);

  // Clear require cache for server app only if rate limit toggle changed? Standard load works cleanly
  const app = require('../server');
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const request = async (urlPath, { method = 'GET', headers = {}, body = undefined, rawBody = undefined } = {}) => {
    const reqHeaders = { ...headers };
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: reqHeaders,
      body: payload
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // binary or plain text response
    }
    return { status: res.status, headers: res.headers, json, text };
  };

  const cleanup = async () => {
    try {
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await new Promise((resolve) => httpServer.close(resolve));
    } catch {}
    try {
      await mongoose.disconnect();
    } catch {}
    try {
      mongodProc.kill('SIGKILL');
    } catch {}
    try {
      fs.rmSync(dbPath, { recursive: true, force: true });
    } catch {}
  };

  return { app, baseUrl, request, cleanup, mongoose };
}

module.exports = { setupTestEnv };
