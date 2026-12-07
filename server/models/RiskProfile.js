const mongoose = require('mongoose');

/**
 * RiskProfile tracks abuse signals, RTO/refusal counts, and admin moderation flags
 * by normalized phone hash/number, email, or delivery address fingerprint.
 * This allows protecting COD and guest checkout without permanently blocking shared IPs.
 */
const riskProfileSchema = new mongoose.Schema(
  {
    identifierType: {
      type: String,
      enum: ['phone', 'email', 'address', 'user'],
      required: true
    },
    identifierValue: {
      type: String,
      required: true,
      trim: true
    },
    // Aggregated risk & fulfillment metrics
    codOrderCount: { type: Number, default: 0 },
    cancelledCount: { type: Number, default: 0 },
    rtoCount: { type: Number, default: 0 },
    refusedDeliveryCount: { type: Number, default: 0 },
    failedAttemptsCount: { type: Number, default: 0 },
    riskScoreOverride: { type: Number, default: null },
    // Admin moderation controls
    isFlagged: { type: Boolean, default: false },
    codDisabled: { type: Boolean, default: false },
    isBlocked: { type: Boolean, default: false },
    cooldownUntil: { type: Date, default: null },
    flagReason: { type: String, trim: true, default: '' },
    lastOrderAt: { type: Date, default: null },
    lastFailedAt: { type: Date, default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
  },
  { timestamps: true }
);

riskProfileSchema.index({ identifierType: 1, identifierValue: 1 }, { unique: true });
riskProfileSchema.index({ isFlagged: 1, codDisabled: 1 });

module.exports = mongoose.model('RiskProfile', riskProfileSchema);
