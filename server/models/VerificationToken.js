const mongoose = require('mongoose');
const securityConfig = require('../config/securityConfig');

const verificationTokenSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true
    },
    token: {
      // Stored as HMAC-SHA256 hex digest (raw OTP is never stored in DB)
      type: String,
      required: true
    },
    type: {
      type: String,
      enum: ['login', 'signup', 'verify-email', 'forgot-password', 'change-email', 'cod-verify', 'signature-change'],
      default: 'login'
    },
    used: {
      type: Boolean,
      default: false
    },
    attempts: {
      type: Number,
      default: 0
    },
    maxAttempts: {
      type: Number,
      default: () => securityConfig.otp.maxVerifyAttempts
    },
    lastSentAt: {
      type: Date,
      default: Date.now
    },
    sendCount: {
      type: Number,
      default: 1
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expires: 0 } // Automatically delete document once expired
    }
  },
  {
    timestamps: true
  }
);

verificationTokenSchema.index({ email: 1, type: 1 });

module.exports = mongoose.model('VerificationToken', verificationTokenSchema);
