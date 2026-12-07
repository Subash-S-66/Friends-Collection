const mongoose = require('mongoose');

/**
 * WebhookEvent stores processed payment gateway webhook event IDs to guarantee
 * replay protection and idempotent handling across retries and concurrent deliveries.
 */
const webhookEventSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, default: 'razorpay' },
    eventId: { type: String, required: true, trim: true },
    eventType: { type: String, required: true, trim: true },
    paymentId: { type: String, default: '' },
    razorpayOrderId: { type: String, default: '' },
    status: {
      type: String,
      enum: ['processing', 'processed', 'ignored', 'failed'],
      default: 'processing'
    },
    processedAt: { type: Date, default: null },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
    }
  },
  { timestamps: true }
);

webhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });
webhookEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('WebhookEvent', webhookEventSchema);
